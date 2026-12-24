/**
 * Does `impact` give a whole answer while the repo is being indexed?
 *
 *   bun run check:stability <database-url> <repo-path> <qualified-name>
 *
 * Copies the repo (its HEAD) to a temp directory, indexes the copy as `stability-<random>`,
 * and polls `impact` on the symbol through two runs in a child process: one where a comment
 * is added at the end of the symbol's own file, and a full one. Every answer must equal the
 * one before the run or the one after it. Exits 1 and prints the ones that do not.
 *
 * The database must be a throwaway with the schema (`bun run db:migrate`): the script
 * refuses the laptop's shared default, the database this environment already points at, and
 * one that holds any repo it did not make. It deletes its repo and its copy when it ends.
 */

import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_DATABASE_URL, resolveCliDatabaseUrl } from "../src/db/postgres-connection.ts";
import type { ImpactResult } from "../src/search/impact.ts";

const PREFIX = "stability-";
const POLL_PAUSE_MS = 20;

function refuse(message: string): never {
  console.error(message);
  process.exit(2);
}

/** Host, port and database name: what makes two URLs the same database. */
function databaseOf(url: string): string {
  const u = new URL(url);
  const host = u.hostname === "localhost" ? "127.0.0.1" : u.hostname;
  return `${host}:${u.port || 5432}${decodeURIComponent(u.pathname)}`;
}

const [databaseUrl, repoPath, symbol] = process.argv.slice(2);
if (!databaseUrl || !repoPath || !symbol) refuse("Usage: bun run check:stability <database-url> <repo-path> <qualified-name>");
if (!URL.canParse(databaseUrl)) refuse(`Not a database URL: ${databaseUrl}`);
if (databaseOf(databaseUrl) === databaseOf(DEFAULT_DATABASE_URL)) refuse("Refused: this is the shared default database. Use a throwaway one.");
const configured = resolveCliDatabaseUrl();
if (configured && databaseOf(databaseUrl) === databaseOf(configured)) {
  refuse("Refused: this is the database DATABASE_URL or DB_URL already names. Use a throwaway one.");
}

// connection.ts opens its pool when it loads, so it and everything on it load after this.
process.env.DATABASE_URL = databaseUrl;
const { sql, closeDb } = await import("../src/db/connection.ts");
const { analyzeImpact } = await import("../src/search/impact.ts");

const others = await sql<{ name: string }[]>`SELECT name FROM ci_repos WHERE NOT starts_with(name, ${PREFIX})`;
if (others.length > 0) refuse(`Refused: the database holds other repos (${others.map((r) => r.name).join(", ")}). Use a throwaway one.`);

const name = `${PREFIX}${crypto.randomUUID().slice(0, 8)}`;
const root = await mkdtemp(join(tmpdir(), "ygg-stability-"));
const copy = join(root, "repo");

async function run(cmd: string[], what: string): Promise<void> {
  const child = Bun.spawn(cmd, { cwd: join(import.meta.dir, ".."), env: process.env, stdout: "ignore", stderr: "pipe" });
  const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`${what} failed (exit ${code}): ${err.trim()}`);
}

const index = (...flags: string[]) =>
  run([process.execPath, "src/cli.ts", "index", "--no-embed", ...flags, copy, name], `indexing ${flags.join(" ")}`);

/**
 * An answer as the comparison sees it: its entries, each as often as it occurs. Without
 * database ids, since every re-extract makes new ones.
 */
function canonical(answer: ImpactResult | null): string {
  if (!answer) return "no symbol found";
  const entries = answer.affected.map((a) =>
    JSON.stringify([a.repo_name, a.file_path, a.qualified_name, a.kind, a.depth, a.edge_kind, a.resolution, a.via]),
  );
  return `${entries.length} affected\n${entries.sort().join("\n")}`;
}

const impact = async () => analyzeImpact(symbol, { repo: name });

/** Poll the symbol through `indexRun`; returns how many answers were neither the old nor the new one. */
async function poll(label: string, indexRun: () => Promise<void>): Promise<number> {
  const before = canonical(await impact());
  const seen = new Map<string, { count: number; firstMs: number; lastMs: number }>();
  let polls = 0;
  let running = true;
  const start = performance.now();
  const ended = indexRun().finally(() => (running = false));
  ended.catch(() => {}); // awaited below, after the last poll
  while (running) {
    const answer = canonical(await impact());
    const at = Math.round(performance.now() - start);
    const s = seen.get(answer) ?? { count: 0, firstMs: at, lastMs: at };
    seen.set(answer, { ...s, count: s.count + 1, lastMs: at });
    polls++;
    await Bun.sleep(POLL_PAUSE_MS);
  }
  await ended;
  const took = Math.round(performance.now() - start);
  const after = canonical(await impact());
  const size = (answer: string) => answer.split("\n", 1)[0];
  const wrong = [...seen].filter(([answer]) => answer !== before && answer !== after);
  const wrongCount = wrong.reduce((n, [, s]) => n + s.count, 0);
  console.log(`${label}: ${polls} answers in ${took} ms, ${wrongCount} differ (before: ${size(before)}; after: ${size(after)})`);
  for (const [answer, s] of wrong) console.log(`  ${s.count} × ${size(answer)}, ${s.firstMs}–${s.lastMs} ms`);
  if (before !== after) console.log(`  the run itself changed the answer: not expected of a comment or a full run`);
  return wrongCount + (before === after ? 0 : 1);
}

let failed = 0;
try {
  await run(["git", "clone", "--quiet", "--local", "--no-hardlinks", resolve(repoPath), copy], "copying the repo");
  await index();
  const found = await impact();
  if (!found) throw new Error(`No symbol found matching: ${symbol}`);
  console.log(`${symbol} in ${found.symbol.file_path}: ${found.affected.length} affected`);
  failed += await poll("one-file run", async () => {
    await appendFile(join(copy, found.symbol.file_path), "\n// check-index-stability\n");
    await index();
  });
  failed += await poll("full run", () => index("--full"));
} finally {
  await sql`DELETE FROM ci_repos WHERE name = ${name}`;
  await rm(root, { recursive: true, force: true });
  await closeDb();
}
console.log(failed === 0 ? "OK: every answer was the old or the new one" : `FAILED: ${failed} answer(s) were neither the old nor the new one`);
process.exit(failed === 0 ? 0 : 1);
