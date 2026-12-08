import type postgres from "postgres";

/**
 * TypeScript `calls` edges from ci_call_sites, resolved through ci_ts_bindings: no type
 * inference, no class hierarchy. A site's callee is a member chain `head.s1.….method`.
 *
 * - `this.m()`: the method or arrow field `m` declared directly in the caller's class
 *   (resolution `local`), static when the caller is static and an instance member when
 *   it is not; only when the extractor found `this` there to be that class's (see
 *   thisBinding in ts-calls.ts).
 * - The head: the file's import binding of that name (`static`), else a top-level
 *   function or class of the same file (`local`). A head the enclosing code declares
 *   (a parameter or local) is not the module binding and stays unresolved.
 * - Each further step: from a module (namespace), the name it exports; from a symbol, a
 *   module-level `Symbol.step = Y` in the symbol's file, to the same file's top-level Y.
 *   Anything else stays unresolved; a site never falls back to a prefix of its chain.
 *   Any step makes the resolution `chain`.
 * - The end must be a function, method or class; the caller itself is never a target.
 * - Sites on one line reaching one target give one edge with the strongest resolution.
 */

export interface TsCallSite {
  id: string;
  fileId: string;
  sourceId: string;
  /** The caller's parent symbol (its class for a method), null at top level. */
  callerParentId: string | null;
  /** The caller is a static member. */
  callerStatic: boolean;
  receiver: string | null;
  receiverKind: string;
  method: string;
  /** The chain's head is a parameter or local declaration around the site; for `this`, it is not the class. */
  declared: boolean;
  line: number;
}

export interface TsCallInput {
  sites: TsCallSite[];
  bindings: { fileId: string; role: "import" | "export"; name: string; symbolId: string | null; targetFileId: string | null }[];
  /** Import bindings as written: a name with an import row but no binding is an unresolved import. */
  imports: { fileId: string; local: string; specifier: string }[];
  symbols: { id: string; fileId: string; name: string; kind: string; parentId: string | null; isLocal: boolean; isStatic: boolean; line: number }[];
  statics: { fileId: string; object: string; property: string; value: string }[];
}

export type TsCallUnresolvedReason =
  | "expression" | "this-member" | "local-binding" | "package-import" | "unresolved-import" | "no-binding"
  | "no-export" | "member-of-symbol" | "namespace-called" | "not-callable";

export type TsCallResolution = "static" | "local" | "chain";

export interface TsCallOutput {
  edges: { sourceId: string; targetId: string; line: number; resolution: TsCallResolution }[];
  resolved: Record<TsCallResolution, number>;
  unresolved: Record<TsCallUnresolvedReason, number>;
}

/** Strongest first, as for Java/Kotlin (see rebuildEdges): static, local, chain. */
const RESOLUTION_RANK: Record<TsCallResolution, number> = { static: 0, local: 1, chain: 2 };

const CALLABLE_TARGETS: ReadonlySet<string> = new Set(["function", "method", "class"]);
/** Kinds a same-file head or a static property value may name. */
const MODULE_VALUES: ReadonlySet<string> = new Set(["function", "class"]);

type Target = { symbolId: string } | { fileId: string };

export function resolveTsCalls(input: TsCallInput): TsCallOutput {
  const key = (...parts: string[]) => parts.join("\0");
  const bindings = new Map<string, Target>();
  for (const b of input.bindings) {
    bindings.set(key(b.fileId, b.role, b.name), b.symbolId !== null ? { symbolId: b.symbolId } : { fileId: b.targetFileId! });
  }
  const imports = new Map<string, string>();
  for (const i of input.imports) if (!imports.has(key(i.fileId, i.local))) imports.set(key(i.fileId, i.local), i.specifier);

  const symbolById = new Map(input.symbols.map((s) => [s.id, s]));
  // A file's top-level function or class of a name; the first declaration wins.
  const moduleValues = new Map<string, TsCallInput["symbols"][number]>();
  const members = new Map<string, TsCallInput["symbols"][number]>();
  for (const s of [...input.symbols].sort((a, b) => a.line - b.line || (a.id < b.id ? -1 : 1))) {
    if (s.parentId === null && !s.isLocal && MODULE_VALUES.has(s.kind)) {
      const k = key(s.fileId, s.name);
      if (!moduleValues.has(k)) moduleValues.set(k, s);
    }
    // Only the class's own members: not a method of an object literal inside one.
    if (s.parentId !== null && !s.isLocal && s.kind === "method") {
      const k = key(s.parentId, String(s.isStatic), s.name);
      if (!members.has(k)) members.set(k, s);
    }
  }
  const statics = new Map<string, string>();
  for (const p of input.statics) {
    const k = key(p.fileId, p.object, p.property);
    if (!statics.has(k)) statics.set(k, p.value);
  }

  const out: TsCallOutput = {
    edges: [],
    resolved: { static: 0, local: 0, chain: 0 },
    unresolved: {
      expression: 0, "this-member": 0, "local-binding": 0, "package-import": 0, "unresolved-import": 0,
      "no-binding": 0, "no-export": 0, "member-of-symbol": 0, "namespace-called": 0, "not-callable": 0,
    },
  };

  const resolveSite = (site: TsCallSite): { targetId: string; resolution: TsCallResolution } | TsCallUnresolvedReason => {
    if (site.receiverKind === "chain-or-expression" && site.receiver === null) return "expression";
    const chain = site.receiver === null ? [site.method] : [...site.receiver.split("."), site.method];
    if (chain[0] === "this") {
      if (chain.length !== 2 || site.callerParentId === null || site.declared) return "this-member";
      const m = members.get(key(site.callerParentId, String(site.callerStatic), chain[1]));
      return m ? { targetId: m.id, resolution: "local" } : "this-member";
    }
    if (site.declared) return "local-binding";

    let cur: Target;
    let resolution: TsCallResolution;
    const imported = bindings.get(key(site.fileId, "import", chain[0]));
    if (imported) {
      cur = imported;
      resolution = "static";
    } else {
      const specifier = imports.get(key(site.fileId, chain[0]));
      if (specifier !== undefined) return specifier.startsWith(".") ? "unresolved-import" : "package-import";
      const own = moduleValues.get(key(site.fileId, chain[0]));
      if (!own) return "no-binding";
      cur = { symbolId: own.id };
      resolution = "local";
    }
    for (const step of chain.slice(1)) {
      resolution = "chain";
      if ("fileId" in cur) {
        const next = bindings.get(key(cur.fileId, "export", step));
        if (!next) return "no-export";
        cur = next;
      } else {
        const sym = symbolById.get(cur.symbolId);
        const value = sym ? statics.get(key(sym.fileId, sym.name, step)) : undefined;
        const target = value === undefined ? undefined : moduleValues.get(key(sym!.fileId, value));
        if (!target) return "member-of-symbol";
        cur = { symbolId: target.id };
      }
    }
    if ("fileId" in cur) return "namespace-called";
    const target = symbolById.get(cur.symbolId);
    if (!target || !CALLABLE_TARGETS.has(target.kind)) return "not-callable";
    return { targetId: target.id, resolution };
  };

  const edges = new Map<string, TsCallOutput["edges"][number]>();
  const ordered = [...input.sites].sort((a, b) =>
    a.fileId < b.fileId ? -1 : a.fileId > b.fileId ? 1 : a.line - b.line || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const site of ordered) {
    const r = resolveSite(site);
    if (typeof r === "string") {
      out.unresolved[r]++;
      continue;
    }
    out.resolved[r.resolution]++;
    if (r.targetId === site.sourceId) continue;
    const k = key(site.sourceId, r.targetId, String(site.line));
    const prev = edges.get(k);
    if (prev && RESOLUTION_RANK[prev.resolution] <= RESOLUTION_RANK[r.resolution]) continue;
    edges.set(k, { sourceId: site.sourceId, targetId: r.targetId, line: site.line, resolution: r.resolution });
  }
  out.edges = [...edges.values()];
  return out;
}

type Tx = postgres.TransactionSql<Record<string, unknown>>;

export const TS_LANGUAGES = ["typescript", "tsx"];

/**
 * Insert the repo's TypeScript `calls` edges inside rebuildEdges' transaction, after it
 * deleted the old ones. Reads ci_ts_bindings, so rebuildTsBindings runs first.
 */
export async function insertTsCallEdges(tx: Tx, repoId: string): Promise<TsCallOutput & { sites: number }> {
  const sites = await tx<TsCallSite[]>`
    SELECT cs.id, cs.file_id AS "fileId", cs.source_symbol_id AS "sourceId", src.parent_id AS "callerParentId", COALESCE(src.is_static, false) AS "callerStatic",
      cs.receiver, cs.receiver_kind AS "receiverKind", cs.method_name AS method, cs.receiver_declared AS declared, cs.line
    FROM ci_call_sites cs
    JOIN ci_files f ON f.id = cs.file_id
    JOIN ci_symbols src ON src.id = cs.source_symbol_id
    WHERE f.repo_id = ${repoId} AND f.language IN ${tx(TS_LANGUAGES)}
    ORDER BY cs.file_id, cs.line, cs.id`;
  if (sites.length === 0) {
    return { ...resolveTsCalls({ sites: [], bindings: [], imports: [], symbols: [], statics: [] }), sites: 0 };
  }
  const bindings = await tx<TsCallInput["bindings"]>`
    SELECT b.file_id AS "fileId", b.role, b.name, b.target_symbol_id AS "symbolId", b.target_file_id AS "targetFileId"
    FROM ci_ts_bindings b JOIN ci_files f ON f.id = b.file_id
    WHERE f.repo_id = ${repoId}`;
  const imports = await tx<TsCallInput["imports"]>`
    SELECT i.file_id AS "fileId", i.local_name AS local, i.specifier
    FROM ci_ts_imports i JOIN ci_files f ON f.id = i.file_id
    WHERE f.repo_id = ${repoId} ORDER BY i.file_id, i.line, i.id`;
  const symbols = await tx<TsCallInput["symbols"]>`
    SELECT s.id, s.file_id AS "fileId", s.name, s.kind, s.parent_id AS "parentId", s.is_local AS "isLocal", COALESCE(s.is_static, false) AS "isStatic", s.start_line AS line
    FROM ci_symbols s JOIN ci_files f ON f.id = s.file_id
    WHERE f.repo_id = ${repoId} AND f.language IN ${tx(TS_LANGUAGES)}`;
  const statics = await tx<TsCallInput["statics"]>`
    SELECT p.file_id AS "fileId", p.object_name AS object, p.property_name AS property, p.value_name AS value
    FROM ci_ts_static_props p JOIN ci_files f ON f.id = p.file_id
    WHERE f.repo_id = ${repoId} ORDER BY p.file_id, p.line`;

  const result = resolveTsCalls({ sites, bindings, imports, symbols, statics });
  for (let i = 0; i < result.edges.length; i += 5000) {
    const chunk = result.edges.slice(i, i + 5000);
    await tx`
      INSERT INTO ci_edges (source_id, target_id, kind, line, resolution)
      SELECT s, t, 'calls', l, r FROM unnest(
        ${tx.array(chunk.map((e) => e.sourceId))}::uuid[],
        ${tx.array(chunk.map((e) => e.targetId))}::uuid[],
        ${tx.array(chunk.map((e) => e.line))}::int[],
        ${tx.array(chunk.map((e) => e.resolution))}::text[]) AS x(s, t, l, r)
      ON CONFLICT (source_id, target_id, kind, line) DO NOTHING`;
  }
  return { ...result, sites: sites.length };
}
