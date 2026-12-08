/**
 * Score yggdrasil's TypeScript callers against the compiler-oracle fixture
 * (scripts/build-ts-callers-fixture.ts).
 *
 *   bun run eval:ts-callers [fixture.json] [--repo <name>]
 *       (default fixture: eval/fixtures/melosys-web-callers.json)
 *
 * `--repo` (or YGGDRASIL_EVAL_REPO) scores against that indexed repo instead of the
 * fixture's `repo`, e.g. a throwaway index of the same commit.
 *
 * yggdrasil's side is `symbol_context`'s `callers` (calls edges) for the fixture's
 * qualified name, run through the real tool handler. A caller is keyed by (file, owner):
 * the owner is the caller's qualified name after its module. Only production callers
 * (not `*.test.*` / `*.spec.*`) are scored. Prints recall and precision overall and per
 * group, then every miss and false positive.
 *
 * Exits 0 on a report, whatever the scores; 1 when the run fails (no fixture, repo not
 * indexed, DB error).
 */
import { closeDb } from "../src/db/connection.ts";
import { getRepo } from "../src/db/repos.ts";
import { symbolContextTool } from "../src/mcp/server.ts";
import { tsModuleName } from "../src/indexer/symbol-extractor.ts";
import { parseEvalArgs } from "./eval-callers-parse.ts";
import { isTestFile } from "./ts-oracle.ts";
import type { FixtureSymbol } from "./build-ts-callers-fixture.ts";

const DEFAULT_FIXTURE = "eval/fixtures/melosys-web-callers.json";

interface Fixture {
  repo: string;
  commit?: string;
  captured?: string;
  symbols: FixtureSymbol[];
}

interface Tally {
  tp: number;
  expected: number;
  found: number;
}

const pct = (num: number, den: number) => (den === 0 ? "  -  " : `${((100 * num) / den).toFixed(1).padStart(5)}%`);

/** `src/a/b.Comp` in `src/a/b.tsx` → `Comp`; `src/a/b.Cls.m` → `Cls.m`. */
export function ownerOf(filePath: string, qualifiedName: string): string {
  const module = tsModuleName(filePath);
  return qualifiedName.startsWith(module + ".") ? qualifiedName.slice(module.length + 1) : qualifiedName;
}

async function main() {
  const args = parseEvalArgs(process.argv.slice(2), DEFAULT_FIXTURE);
  const file = Bun.file(args.fixturePath);
  if (!(await file.exists())) {
    console.error(`No fixture at ${args.fixturePath}. Build one with scripts/build-ts-callers-fixture.ts.`);
    process.exitCode = 1;
    return;
  }
  const fixture = (await file.json()) as Fixture;
  const repoName = args.repo ?? fixture.repo;
  const repo = await getRepo(repoName);
  if (!repo) {
    console.error(`Repo "${repoName}" is not indexed.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Fixture:  ${args.fixturePath} (${fixture.symbols.length} symbols, commit ${fixture.commit ?? "?"}, captured ${fixture.captured ?? "?"})`);
  console.log(`Index:    ${repo.name} last_commit=${repo.last_commit ?? "?"}`);
  if (fixture.commit && !repo.last_commit?.startsWith(fixture.commit)) {
    console.log(`WARNING:  index last_commit does not start with fixture commit ${fixture.commit}; scores mix two code states.`);
  }
  console.log("");

  const totals = new Map<string, Tally>();
  const add = (k: string, t: Tally) => {
    const cur = totals.get(k) ?? { tp: 0, expected: 0, found: 0 };
    totals.set(k, { tp: cur.tp + t.tp, expected: cur.expected + t.expected, found: cur.found + t.found });
  };
  const misses: string[] = [];
  const falsePositives: string[] = [];
  const rows: string[][] = [];

  for (const s of fixture.symbols) {
    const expected = new Map(s.callers.map((c) => [`${c.file}#${c.owner}`, c]));
    const res = await symbolContextTool({ qualified_name: s.qualified_name, repo: repoName });
    const body = JSON.parse(res.content[0].text.startsWith("{") ? res.content[0].text : "{}");
    const label = s.qualified_name.split("/").pop()!;
    if (!body.symbol || body.symbol.qualified_name !== s.qualified_name) {
      misses.push(`${label}: symbol not found in the index (${res.content[0].text.slice(0, 80)})`);
    }
    const found = new Map<string, { file_path: string; qualified_name: string; kind?: string }>();
    for (const c of (body.callers ?? []) as { file_path: string; qualified_name: string }[]) {
      if (isTestFile(c.file_path)) continue;
      found.set(`${c.file_path}#${ownerOf(c.file_path, c.qualified_name)}`, c);
    }
    const tp = [...found.keys()].filter((k) => expected.has(k)).length;
    const t = { tp, expected: expected.size, found: found.size };
    add("all", t);
    add(s.group, t);
    if (s.subgroup) add(`${s.group}/${s.subgroup}`, t);
    for (const [k, c] of expected) {
      if (!found.has(k)) misses.push(`${label} [${s.group}]: ${k} (${c.owner_kind}, line ${c.lines.join(",")}, ${c.how.join("+")})`);
    }
    for (const k of found.keys()) if (!expected.has(k)) falsePositives.push(`${label} [${s.group}]: ${k}`);
    rows.push([label, s.group + (s.subgroup ? `/${s.subgroup}` : ""), String(expected.size), String(tp), String(found.size - tp), pct(tp, expected.size)]);
  }

  const header = ["symbol", "group", "expected", "found", "FP", "recall"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (r: string[]) => r.map((c, i) => (i < 2 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ");
  console.log(fmt(header));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) console.log(fmt(r));
  console.log("");
  console.log("Production callers (symbol_context callers, keyed by file + owner):");
  const order = ["all", "hooks", "components", "components/nav", "components/wrapped", "components/plain", "api-util", "other"];
  for (const k of order) {
    const t = totals.get(k);
    if (!t) continue;
    console.log(`  ${k.padEnd(20)} recall ${pct(t.tp, t.expected)} (${t.tp}/${t.expected})   precision ${pct(t.tp, t.found)} (${t.tp}/${t.found})`);
  }
  console.log("");
  console.log(`Misses (${misses.length}):`);
  for (const m of misses) console.log(`  ${m}`);
  console.log(`False positives (${falsePositives.length}):`);
  for (const f of falsePositives) console.log(`  ${f}`);
}

try {
  await main();
} catch (e) {
  console.error("eval-ts-callers failed:", e);
  process.exitCode = 1;
} finally {
  await closeDb();
}
