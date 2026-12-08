/**
 * Build the TypeScript caller fixture with the compiler oracle (scripts/ts-oracle.ts).
 *
 *   bun scripts/build-ts-callers-fixture.ts <repo-path> [--out eval/fixtures/melosys-web-callers.json] [--repo melosys-web] [--seed N]
 *
 * Picks 40 symbols in four groups of 10 from the repo's production files, each with at
 * least one production caller the oracle finds (a symbol without one scores nothing):
 *   hooks       top-level functions named `use…`;
 *   components  PascalCase top-level functions or classes in .tsx/.jsx: 3 reached as
 *               `<Nav.X>`, 2 whose file's default export wraps them (`connect(…)(X)`,
 *               `connector(X)`), 5 others;
 *   api-util    top-level functions with a production caller through `Api.…` or `Utils.…`;
 *   other       the remaining camelCase top-level functions and methods of top-level classes.
 * Each pool is sorted by (file, name) and shuffled with a fixed seed, and the first
 * symbols with a production caller are taken: the selection never looks at yggdrasil.
 *
 * Per symbol the fixture keeps every production caller (file, owner, owner kind, lines,
 * how), and counts production hits without an owner and hits in test files apart.
 * A wrapped default export's importers reach the component through the default export,
 * not its declaration, so for those the hits of the default export are added.
 */
import ts from "typescript";
import { execFileSync } from "node:child_process";
import { createOracle, isTestFile, type OracleHit, type OwnerKind } from "./ts-oracle.ts";
import { tsModuleName } from "../src/indexer/symbol-extractor.ts";

type Group = "hooks" | "components" | "api-util" | "other";
type Subgroup = "nav" | "wrapped" | "plain" | null;

interface Candidate {
  file: string;
  name: string;
  /** After the module: `name` or `Class.method`. */
  member: string;
  kind: "function" | "class" | "method";
  pos: number;
  /** For a wrapped component: the `default` export's position. */
  defaultPos?: number;
}

export interface FixtureCaller {
  file: string;
  owner: string;
  owner_kind: OwnerKind;
  lines: number[];
  how: ("call" | "jsx")[];
}

export interface FixtureSymbol {
  group: Group;
  subgroup?: Exclude<Subgroup, null>;
  qualified_name: string;
  file: string;
  kind: string;
  callers: FixtureCaller[];
  /** Production hits outside any stored owner (module-level code, HOC arguments). */
  no_owner_hits: { file: string; line: number; callee: string }[];
  test_hits: number;
}

function argValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/** mulberry32 */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: T[], seed: number): T[] {
  const r = rng(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The identifier a default export `hoc(X)`, `hoc(…)(X)` or `a(b(X))` wraps. */
function wrappedName(expr: ts.Expression): string | null {
  if (!ts.isCallExpression(expr) || expr.arguments.length !== 1) return null;
  const arg = expr.arguments[0];
  if (ts.isIdentifier(arg)) return arg.text;
  return wrappedName(arg);
}

function candidates(sf: ts.SourceFile, file: string): Candidate[] {
  const out: Candidate[] = [];
  let wrapped: { name: string; pos: number } | null = null;
  for (const st of sf.statements) {
    if (ts.isExportAssignment(st) && !st.isExportEquals) {
      const name = wrappedName(st.expression);
      if (name) wrapped = { name, pos: st.getStart(sf) + "export ".length };
    }
  }
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.body && !st.asteriskToken) {
      out.push({ file, name: st.name.text, member: st.name.text, kind: "function", pos: st.name.getStart(sf) });
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        const init = d.initializer;
        if (ts.isArrowFunction(init) || (ts.isFunctionExpression(init) && !init.asteriskToken)) {
          out.push({ file, name: d.name.text, member: d.name.text, kind: "function", pos: d.name.getStart(sf) });
        }
      }
    } else if (ts.isClassDeclaration(st) && st.name && !(ts.getCombinedModifierFlags(st) & ts.ModifierFlags.Abstract)) {
      const cls = st.name.text;
      out.push({ file, name: cls, member: cls, kind: "class", pos: st.name.getStart(sf) });
      for (const m of st.members) {
        if (ts.isMethodDeclaration(m) && m.body && ts.isIdentifier(m.name)) {
          out.push({ file, name: m.name.text, member: `${cls}.${m.name.text}`, kind: "method", pos: m.name.getStart(sf) });
        }
      }
    }
  }
  if (wrapped) for (const c of out) if (c.kind !== "method" && c.name === wrapped.name) c.defaultPos = wrapped.pos;
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const root = args.find((a) => !a.startsWith("--") && !args[args.indexOf(a) - 1]?.startsWith("--"));
  if (!root) {
    console.error("usage: bun scripts/build-ts-callers-fixture.ts <repo-path> [--out path] [--repo name] [--seed N]");
    process.exit(1);
  }
  const out = argValue(args, "--out") ?? "eval/fixtures/melosys-web-callers.json";
  const repoName = argValue(args, "--repo") ?? "melosys-web";
  const seed = Number(argValue(args, "--seed") ?? 20261209);
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

  const oracle = await createOracle(root);
  const all: Candidate[] = [];
  for (const file of oracle.files) {
    if (isTestFile(file) || file.endsWith(".d.ts") || !file.startsWith("src/")) continue;
    const sf = oracle.program.getSourceFile(`${root}/${file}`);
    if (sf) all.push(...candidates(sf, file));
  }
  all.sort((a, b) => (a.file + "\0" + a.member).localeCompare(b.file + "\0" + b.member));

  const isHook = (c: Candidate) => c.kind === "function" && /^use[A-Z0-9]/.test(c.name);
  const isComponent = (c: Candidate) => c.kind !== "method" && /^[A-Z]/.test(c.name) && /\.[jt]sx$/.test(c.file);
  const isFunction = (c: Candidate) => c.kind === "function" && /^[a-z]/.test(c.name) && !isHook(c);

  const hitsMemo = new Map<Candidate, OracleHit[]>();
  const hitsOf = (c: Candidate) => {
    let h = hitsMemo.get(c);
    if (!h) {
      h = oracle.callHits(c.file, c.pos);
      if (c.defaultPos !== undefined) {
        const seen = new Set(h.map((x) => `${x.file}:${x.line}:${x.callee}`));
        for (const x of oracle.callHits(c.file, c.defaultPos)) if (!seen.has(`${x.file}:${x.line}:${x.callee}`)) h.push(x);
      }
      hitsMemo.set(c, h);
    }
    return h;
  };
  const prodOwned = (c: Candidate) => hitsOf(c).filter((h) => !isTestFile(h.file) && h.owner !== null);
  const viaNamespace = (c: Candidate) => prodOwned(c).some((h) => /^(Api|Utils)\./.test(h.callee));
  const viaNav = (c: Candidate) => prodOwned(c).some((h) => h.callee.startsWith("Nav."));

  const picked: { c: Candidate; group: Group; subgroup: Subgroup }[] = [];
  const taken = new Set<Candidate>();
  const take = (pool: Candidate[], n: number, group: Group, subgroup: Subgroup, accept: (c: Candidate) => boolean, salt: number) => {
    let got = 0;
    for (const c of shuffle(pool, seed + salt)) {
      if (got === n) break;
      if (taken.has(c) || !accept(c) || prodOwned(c).length === 0) continue;
      taken.add(c);
      picked.push({ c, group, subgroup });
      got++;
    }
    if (got < n) console.warn(`only ${got} of ${n} for ${group}${subgroup ? "/" + subgroup : ""}`);
  };

  take(all.filter(isHook), 10, "hooks", null, () => true, 1);
  const components = all.filter(isComponent);
  take(components.filter((c) => c.file.startsWith("src/navFrontend/")), 3, "components", "nav", viaNav, 2);
  take(components.filter((c) => c.defaultPos !== undefined), 2, "components", "wrapped", () => true, 3);
  take(components, 5, "components", "plain", (c) => c.defaultPos === undefined && !c.file.startsWith("src/navFrontend/"), 4);
  const fnPool = all.filter((c) => isFunction(c) && (c.file.startsWith("src/services/") || c.file.startsWith("src/utils/")));
  take(fnPool, 10, "api-util", null, viaNamespace, 5);
  take(all.filter((c) => isFunction(c) || c.kind === "method"), 10, "other", null, (c) => !viaNamespace(c), 6);

  const symbols: FixtureSymbol[] = picked.map(({ c, group, subgroup }) => {
    const hits = hitsOf(c);
    const byOwner = new Map<string, FixtureCaller>();
    for (const h of hits) {
      if (isTestFile(h.file) || h.owner === null) continue;
      const k = `${h.file}#${h.owner}`;
      let caller = byOwner.get(k);
      if (!caller) byOwner.set(k, (caller = { file: h.file, owner: h.owner, owner_kind: h.ownerKind!, lines: [], how: [] }));
      caller.lines.push(h.line);
      if (!caller.how.includes(h.how)) caller.how.push(h.how);
    }
    return {
      group,
      ...(subgroup ? { subgroup } : {}),
      qualified_name: `${tsModuleName(c.file)}.${c.member}`,
      file: c.file,
      kind: c.kind,
      callers: [...byOwner.values()].sort((a, b) => (a.file + a.owner).localeCompare(b.file + b.owner)),
      no_owner_hits: hits.filter((h) => !isTestFile(h.file) && h.owner === null).map((h) => ({ file: h.file, line: h.line, callee: h.callee })),
      test_hits: hits.filter((h) => isTestFile(h.file)).length,
    };
  });

  const fixture = {
    repo: repoName,
    commit,
    captured: new Date().toISOString().slice(0, 10),
    source: "TypeScript language service findReferences (scripts/build-ts-callers-fixture.ts)",
    seed,
    symbols,
  };
  await Bun.write(out, JSON.stringify(fixture, null, 2) + "\n");
  const callers = symbols.reduce((n, s) => n + s.callers.length, 0);
  const noOwner = symbols.reduce((n, s) => n + s.no_owner_hits.length, 0);
  console.log(`Wrote ${out}: ${symbols.length} symbols, ${callers} production callers, ${noOwner} production hits without an owner`);
}

await main();
