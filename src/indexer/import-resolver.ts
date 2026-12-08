import { sql } from "../db/connection.ts";
import { insertEdgesInBatches, type EdgeInsert } from "../db/edges.ts";
import type { ExtractedImport, TsImport, TsExport } from "./symbol-extractor.ts";

/** Store raw imports for a file in ci_import_map. */
export async function storeImports(
  fileId: string,
  imports: ExtractedImport[],
): Promise<void> {
  if (imports.length === 0) return;
  await sql`
    INSERT INTO ci_import_map ${sql(
      imports.map((imp) => ({
        file_id: fileId,
        import_path: imp.importPath,
        alias: imp.alias,
        is_wildcard: imp.isWildcard,
      })),
      "file_id",
      "import_path",
      "alias",
      "is_wildcard",
    )}
  `;
}

/**
 * Resolve imports for an entire repo after all files have been indexed.
 * Creates ci_edges with kind="imports" from each file's class/interface/object
 * to the symbols they import.
 *
 * Strategy:
 * - Exact imports: match import_path against ci_symbols.qualified_name
 * - Wildcard imports: match all symbols whose qualified_name starts with the package prefix
 *   and are top-level (class, interface, enum, object)
 */
export async function resolveImports(repoId: string): Promise<number> {
  // Step 1: Resolve exact (non-wildcard) imports
  // For each import, find the matching symbol and link the importing file's
  // container symbol (class/object) to the imported symbol
  const exactEdges = await sql<EdgeInsert[]>`
    WITH resolved AS (
      SELECT DISTINCT
        im.file_id,
        im.import_path,
        target.id as target_id
      FROM ci_import_map im
      JOIN ci_files f ON f.id = im.file_id
      JOIN ci_symbols target ON target.qualified_name = im.import_path
      JOIN ci_files tf ON tf.id = target.file_id
      WHERE f.repo_id = ${repoId}
        AND im.is_wildcard = false
        AND tf.repo_id = ${repoId}
    )
    SELECT
      source.id as source_id,
      r.target_id,
      'imports' as kind,
      null::int as line
    FROM resolved r
    JOIN ci_symbols source ON source.file_id = r.file_id
      AND source.kind IN ('class', 'interface', 'enum', 'object')
      AND source.parent_id IS NULL
  `;

  // Step 2: Resolve wildcard imports
  // import no.nav.melosys.domain.* → match all top-level symbols in that package
  const wildcardEdges = await sql<EdgeInsert[]>`
    WITH wildcard_imports AS (
      SELECT DISTINCT
        im.file_id,
        im.import_path as package_prefix
      FROM ci_import_map im
      JOIN ci_files f ON f.id = im.file_id
      WHERE f.repo_id = ${repoId}
        AND im.is_wildcard = true
    ),
    resolved AS (
      SELECT DISTINCT
        wi.file_id,
        target.id as target_id
      FROM wildcard_imports wi
      JOIN ci_symbols target ON target.qualified_name LIKE wi.package_prefix || '.%'
        AND target.kind IN ('class', 'interface', 'enum', 'object')
        AND target.parent_id IS NULL
      JOIN ci_files tf ON tf.id = target.file_id
      WHERE tf.repo_id = ${repoId}
        -- Only match direct children of the package, not nested classes
        AND target.qualified_name NOT LIKE wi.package_prefix || '.%.%'
    )
    SELECT
      source.id as source_id,
      r.target_id,
      'imports' as kind,
      null::int as line
    FROM resolved r
    JOIN ci_symbols source ON source.file_id = r.file_id
      AND source.kind IN ('class', 'interface', 'enum', 'object')
      AND source.parent_id IS NULL
    WHERE source.id != r.target_id
  `;

  const allEdges = [...exactEdges, ...wildcardEdges];

  if (allEdges.length > 0) {
    await insertEdgesInBatches(allEdges);
  }

  return allEdges.length;
}

/** Delete all import edges for a repo (before re-resolving). */
export async function deleteImportEdges(repoId: string): Promise<number> {
  const result = await sql`
    DELETE FROM ci_edges e
    USING ci_symbols s, ci_files f
    WHERE e.source_id = s.id
      AND s.file_id = f.id
      AND f.repo_id = ${repoId}
      AND e.kind = 'imports'
  `;
  return result.count;
}

// ── TypeScript: imports and exports resolved by file ──

/** Store a TypeScript file's import bindings and exports for Phase 2. */
export async function storeTsModule(fileId: string, imports: TsImport[], exports: TsExport[]): Promise<void> {
  if (imports.length > 0) {
    await sql`
      INSERT INTO ci_ts_imports ${sql(
        imports.map((i) => ({ file_id: fileId, local_name: i.local, imported_name: i.imported, specifier: i.specifier, line: i.line })),
        "file_id", "local_name", "imported_name", "specifier", "line",
      )}
    `;
  }
  if (exports.length > 0) {
    await sql`
      INSERT INTO ci_ts_exports ${sql(
        exports.map((e) => ({
          file_id: fileId, exported_name: e.exported, local_name: e.local, specifier: e.specifier,
          imported_name: e.imported, wrapped: e.wrapped, line: e.line,
        })),
        "file_id", "exported_name", "local_name", "specifier", "imported_name", "wrapped", "line",
      )}
    `;
  }
}

/** Re-exports followed at most this many modules deep. */
export const MAX_REEXPORT_HOPS = 5;

const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx"];

/**
 * A relative specifier → the indexed file it names, as `moduleResolution: bundler` does:
 * the exact file, then the path plus `.ts`, `.tsx`, `.js`, `.jsx`, then `<path>/index.*`.
 * A `.js`/`.jsx` specifier also matches the `.ts`/`.tsx` file beside it. A specifier that
 * names a directory (`./foo/`, `.`, `./`, `..`, `../`) matches only its `index.*`. Null for
 * a package or alias specifier, a path outside the repo, or no indexed file.
 */
export function resolveRelativeSpecifier(fromPath: string, specifier: string, files: ReadonlySet<string>): string | null {
  if (!(specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../"))) return null;
  const parts = fromPath.split("/").slice(0, -1);
  for (const seg of specifier.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  const base = parts.join("/");
  const dirOnly = specifier.endsWith("/") || /(^|\/)\.\.?$/.test(specifier);
  const candidates = base === "" || dirOnly ? [] : [base, ...RESOLVE_EXTENSIONS.map((ext) => base + ext)];
  const jsExt = dirOnly ? null : /\.(js|jsx)$/.exec(base);
  if (jsExt) {
    const stem = base.slice(0, -jsExt[0].length);
    candidates.push(stem + ".ts", stem + ".tsx");
  }
  const dir = base === "" ? "" : base + "/";
  candidates.push(...RESOLVE_EXTENSIONS.map((ext) => `${dir}index${ext}`));
  return candidates.find((c) => files.has(c)) ?? null;
}

export type TsTarget = { symbolId: string } | { fileId: string };

export type TsUnresolvedReason =
  | "package" | "file-not-found" | "no-export" | "no-symbol" | "ambiguous" | "hop-limit" | "cycle";

export interface TsResolveInput {
  files: { id: string; path: string }[];
  imports: { fileId: string; local: string; imported: string; specifier: string }[];
  exports: { fileId: string; exported: string | null; local: string | null; specifier: string | null; imported: string | null; wrapped: boolean }[];
  /** Top-level, non-local symbols of the files, by name; `line` is the declaration's start line. */
  symbols: { fileId: string; id: string; name: string; kind: string; line: number }[];
}

export interface TsResolveOutput {
  /** (file, local name) → target, for each resolved import binding. */
  imports: { fileId: string; name: string; target: TsTarget }[];
  /** (file, exported name) → target, for each resolvable exported name, `export *` expanded. */
  exports: { fileId: string; name: string; target: TsTarget }[];
  /** Import bindings left unresolved, by reason; and with a relative specifier, each one. */
  unresolved: Record<TsUnresolvedReason, number>;
  unresolvedRelative: { fileId: string; local: string; specifier: string; reason: TsUnresolvedReason }[];
}

/**
 * The kinds a top-level TypeScript declaration is stored as; a type-only kind ranks below a
 * value of the same name (`interface X` + `const X`). Member kinds (`method`: an abstract
 * class's methods are stored without a parent) are never a bind target.
 */
const KIND_RANK: Record<string, number> = { class: 0, function: 0, enum: 0, interface: 1, type: 1 };

type Resolution = { target: TsTarget; hops: number } | { reason: TsUnresolvedReason };

const sameTarget = (a: TsTarget, b: TsTarget): boolean =>
  "symbolId" in a ? "symbolId" in b && a.symbolId === b.symbolId : "fileId" in b && a.fileId === b.fileId;

/**
 * Resolve every TypeScript import binding and exported name of a repo to a symbol, or to
 * a module for a namespace (`import * as X`, `export * as X`, `export { X }` of one).
 * Pure: Phase 2 loads the rows and stores the result (see rebuildTsBindings).
 */
export function resolveTsModules(input: TsResolveInput): TsResolveOutput {
  const pathById = new Map(input.files.map((f) => [f.id, f.path]));
  const idByPath = new Map(input.files.map((f) => [f.path, f.id]));
  const paths = new Set(idByPath.keys());

  // Same rank: the first declaration in the file (merged interfaces, enums) wins.
  const symbolsByFile = new Map<string, Map<string, { id: string; rank: number; line: number }>>();
  for (const s of input.symbols) {
    const rank = KIND_RANK[s.kind];
    if (rank === undefined) continue;
    let byName = symbolsByFile.get(s.fileId);
    if (!byName) symbolsByFile.set(s.fileId, (byName = new Map()));
    const prev = byName.get(s.name);
    const better = !prev || rank < prev.rank ||
      (rank === prev.rank && (s.line < prev.line || (s.line === prev.line && s.id < prev.id)));
    if (better) byName.set(s.name, { id: s.id, rank, line: s.line });
  }
  const importsByFile = new Map<string, Map<string, TsResolveInput["imports"][number]>>();
  for (const i of input.imports) {
    let byLocal = importsByFile.get(i.fileId);
    if (!byLocal) importsByFile.set(i.fileId, (byLocal = new Map()));
    if (!byLocal.has(i.local)) byLocal.set(i.local, i);
  }
  const namedExports = new Map<string, Map<string, TsResolveInput["exports"][number]>>();
  const starExports = new Map<string, string[]>();
  for (const e of input.exports) {
    if (e.exported === null) {
      if (e.specifier !== null) {
        const list = starExports.get(e.fileId) ?? [];
        list.push(e.specifier);
        starExports.set(e.fileId, list);
      }
      continue;
    }
    let byName = namedExports.get(e.fileId);
    if (!byName) namedExports.set(e.fileId, (byName = new Map()));
    // The first wins; a later one with a resolvable binding replaces an anonymous one.
    const prev = byName.get(e.exported);
    if (!prev || (prev.local === null && prev.specifier === null)) byName.set(e.exported, e);
  }

  const moduleOf = (fileId: string, specifier: string): string | null | "package" => {
    const relative = resolveRelativeSpecifier(pathById.get(fileId)!, specifier, paths);
    if (relative !== null) return idByPath.get(relative)!;
    return specifier.startsWith(".") ? null : "package";
  };

  // A module's name `imported` ('*' for the module itself) reached from another module.
  const fromModule = (fileId: string, specifier: string, imported: string): Resolution => {
    const target = moduleOf(fileId, specifier);
    if (target === "package") return { reason: "package" };
    if (target === null) return { reason: "file-not-found" };
    if (imported === "*") return { target: { fileId: target }, hops: 0 };
    const r = resolveExport(target, imported);
    return "target" in r ? { target: r.target, hops: r.hops + 1 } : r;
  };

  const bindingMemo = new Map<string, Resolution>();
  const exportMemo = new Map<string, Resolution>();
  const inProgress = new Set<string>();

  // A binding `local` of the file: an import, else a top-level symbol.
  const resolveLocal = (fileId: string, local: string, sameFileOnly: boolean): Resolution => {
    const imp = sameFileOnly ? undefined : importsByFile.get(fileId)?.get(local);
    if (imp) return resolveImport(fileId, imp.local);
    const sym = symbolsByFile.get(fileId)?.get(local);
    return sym ? { target: { symbolId: sym.id }, hops: 0 } : { reason: "no-symbol" };
  };

  function resolveImport(fileId: string, local: string): Resolution {
    const key = `${fileId}\0${local}`;
    const memo = bindingMemo.get(key);
    if (memo) return memo;
    const imp = importsByFile.get(fileId)!.get(local)!;
    const r = fromModule(fileId, imp.specifier, imp.imported);
    bindingMemo.set(key, r);
    return r;
  }

  function resolveExport(fileId: string, name: string): Resolution {
    const key = `${fileId}\0${name}`;
    const memo = exportMemo.get(key);
    if (memo) return memo;
    if (inProgress.has(key)) return { reason: "cycle" };
    inProgress.add(key);
    let r: Resolution;
    const e = namedExports.get(fileId)?.get(name);
    if (e) {
      if (e.specifier !== null) r = fromModule(fileId, e.specifier, e.imported ?? name);
      else if (e.local !== null) r = resolveLocal(fileId, e.local, e.wrapped);
      else r = { reason: "no-symbol" };
    } else {
      r = { reason: "no-export" };
      // `export *` never re-exports a default. A star source provides the name when the
      // module it names has it among its exported names (exportedNames), however that
      // resolves: to a symbol, or failing (a package, a missing file, a cycle, no stored
      // symbol). A star specifier that is a package or a missing file provides nothing.
      // One provider: its result. Several: a symbol or module when at least one reaches it
      // and every other reaches the same one or fails only by hop-limit (a cut-off path
      // proves no other binding); none reaching one: the first provider's failure; else
      // ambiguous, and so not exported.
      if (name !== "default") {
        const provided: Resolution[] = [];
        for (const spec of starExports.get(fileId) ?? []) {
          const s = fromModule(fileId, spec, name);
          const source = moduleOf(fileId, spec);
          if (source !== null && source !== "package" && exportedNames(source, 0, new Set()).has(name)) provided.push(s);
          else if (!("target" in s) && s.reason !== "no-export" && r.reason === "no-export") r = s;
        }
        const reached = provided.filter((p): p is Extract<Resolution, { target: TsTarget }> => "target" in p);
        if (provided.length === 1 || (provided.length > 1 && reached.length === 0)) r = provided[0];
        else if (provided.length > 1) {
          const best = reached.reduce((a, b) => (b.hops < a.hops ? b : a));
          r = provided.every((p) => ("target" in p ? sameTarget(p.target, best.target) : p.reason === "hop-limit"))
            ? best
            : { reason: "ambiguous" };
        }
      }
    }
    if ("target" in r && r.hops > MAX_REEXPORT_HOPS) r = { reason: "hop-limit" };
    inProgress.delete(key);
    exportMemo.set(key, r);
    return r;
  }

  // Every name a module exports: its named exports plus, through `export *`, each star
  // target's names other than `default`.
  const namesMemo = new Map<string, Set<string>>();
  const exportedNames = (fileId: string, depth: number, seen: Set<string>): Set<string> => {
    const memo = namesMemo.get(fileId);
    if (memo) return memo;
    const names = new Set(namedExports.get(fileId)?.keys() ?? []);
    if (depth < MAX_REEXPORT_HOPS && !seen.has(fileId)) {
      seen.add(fileId);
      for (const spec of starExports.get(fileId) ?? []) {
        const target = moduleOf(fileId, spec);
        if (target === null || target === "package") continue;
        for (const n of exportedNames(target, depth + 1, seen)) if (n !== "default") names.add(n);
      }
      seen.delete(fileId);
    }
    if (depth === 0) namesMemo.set(fileId, names);
    return names;
  };

  const out: TsResolveOutput = {
    imports: [], exports: [],
    unresolved: { package: 0, "file-not-found": 0, "no-export": 0, "no-symbol": 0, ambiguous: 0, "hop-limit": 0, cycle: 0 },
    unresolvedRelative: [],
  };
  for (const [fileId, byLocal] of importsByFile) {
    for (const imp of byLocal.values()) {
      const r = resolveImport(fileId, imp.local);
      if ("target" in r) out.imports.push({ fileId, name: imp.local, target: r.target });
      else {
        out.unresolved[r.reason]++;
        if (r.reason !== "package") out.unresolvedRelative.push({ fileId, local: imp.local, specifier: imp.specifier, reason: r.reason });
      }
    }
  }
  for (const f of input.files) {
    for (const name of exportedNames(f.id, 0, new Set())) {
      const r = resolveExport(f.id, name);
      if ("target" in r) out.exports.push({ fileId: f.id, name, target: r.target });
    }
  }
  return out;
}

/**
 * Rebuild ci_ts_bindings for a repo from ci_ts_imports, ci_ts_exports and the TypeScript
 * files' top-level symbols, in one transaction. Runs on every index run that changed a
 * file: symbol ids change whenever a target file is re-extracted.
 */
export async function rebuildTsBindings(repoId: string): Promise<TsResolveOutput & { files: number }> {
  const files = await sql<{ id: string; path: string }[]>`
    SELECT id, path FROM ci_files WHERE repo_id = ${repoId} AND language IN ('typescript', 'tsx')`;
  const imports = await sql<TsResolveInput["imports"]>`
    SELECT i.file_id AS "fileId", i.local_name AS local, i.imported_name AS imported, i.specifier
    FROM ci_ts_imports i JOIN ci_files f ON f.id = i.file_id
    WHERE f.repo_id = ${repoId} ORDER BY i.file_id, i.line, i.id`;
  const exports = await sql<TsResolveInput["exports"]>`
    SELECT e.file_id AS "fileId", e.exported_name AS exported, e.local_name AS local, e.specifier,
      e.imported_name AS imported, e.wrapped
    FROM ci_ts_exports e JOIN ci_files f ON f.id = e.file_id
    WHERE f.repo_id = ${repoId} ORDER BY e.file_id, e.line, e.id`;
  const symbols = await sql<TsResolveInput["symbols"]>`
    SELECT s.file_id AS "fileId", s.id, s.name, s.kind, s.start_line AS line
    FROM ci_symbols s JOIN ci_files f ON f.id = s.file_id
    WHERE f.repo_id = ${repoId} AND f.language IN ('typescript', 'tsx')
      AND s.parent_id IS NULL AND NOT s.is_local`;

  const result = resolveTsModules({ files, imports, exports, symbols });
  const rows = [
    ...result.imports.map((r) => ({ ...r, role: "import" })),
    ...result.exports.map((r) => ({ ...r, role: "export" })),
  ];
  await sql.begin(async (tx) => {
    await tx`
      DELETE FROM ci_ts_bindings b USING ci_files f
      WHERE b.file_id = f.id AND f.repo_id = ${repoId}`;
    for (let i = 0; i < rows.length; i += 5000) {
      const chunk = rows.slice(i, i + 5000);
      await tx`
        INSERT INTO ci_ts_bindings (file_id, role, name, target_symbol_id, target_file_id)
        SELECT * FROM unnest(
          ${tx.array(chunk.map((r) => r.fileId))}::uuid[],
          ${tx.array(chunk.map((r) => r.role))}::text[],
          ${tx.array(chunk.map((r) => r.name))}::text[],
          ${tx.array(chunk.map((r) => ("symbolId" in r.target ? r.target.symbolId : null)))}::uuid[],
          ${tx.array(chunk.map((r) => ("fileId" in r.target ? r.target.fileId : null)))}::uuid[])
        ON CONFLICT DO NOTHING`;
    }
  });
  return { ...result, files: files.length };
}
