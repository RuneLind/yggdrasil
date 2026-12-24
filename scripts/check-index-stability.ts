/**
 * Does `impact` give a whole answer while the repo is being indexed?
 *
 *   bun run check:stability <database-url> <repo-path> <qualified-name>
 *
 * Copies the repo (its HEAD) to a temp directory, indexes the copy as `stability-<random>`,
 * and polls `impact` on the symbol through two runs in a child process: one where a comment
 * is added at the end of the symbol's own file, and a full one. Every answer must equal the
 * one before the run or the one after it. When those two differ, the difference is printed;
 * it is not a failure.
 *
 * Exit codes: 0 when every answer was the old or the new one. 1 when one was neither (each
 * is printed), when a run indexed other files than it should or ended before any answer
 * came back, on any other error, and when the clean-up failed. 2 when the arguments or the
 * database are refused.
 *
 * The database must be a throwaway with the schema (`bun run db:migrate`), its URL written
 * plainly with host, port and database name: the script refuses the laptop's shared
 * default, the databases DATABASE_URL and DB_URL name, and one that holds any repo it did
 * not make. It deletes its repo and its copy when it ends, or says what it left behind.
 */

import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openPostgres } from "../src/db/postgres-connection.ts";
import type { ImpactResult } from "../src/search/impact.ts";
import { refusalFor } from "./stability-guard.ts";
import { difference, pollThrough } from "./stability-poll.ts";

const PREFIX = "stability-";
const MAX_DIFFERENCE_LINES = 20;
/** Bounds the deletes of the clean-up, and closing the pool: `closeDb` never returns after a connection is cut in a transaction. */
const CLEAN_UP_MS = 5_000;
const CLOSE_MS = 2_000;

function refuse(message: string): never {
  console.error(message);
  process.exit(2);
}

const [databaseUrl, repoPath, symbol] = process.argv.slice(2);
if (!databaseUrl || !repoPath || !symbol) refuse("Usage: bun run check:stability <database-url> <repo-path> <qualified-name>");
const refusal = refusalFor(databaseUrl);
if (refusal) refuse(refusal);

// connection.ts opens its pool when it loads, so it and everything on it load after this.
process.env.DATABASE_URL = databaseUrl;
const { sql, closeDb } = await import("../src/db/connection.ts");
const { analyzeImpact } = await import("../src/search/impact.ts");

const others = await sql<{ name: string }[]>`SELECT name FROM ci_repos WHERE NOT starts_with(name, ${PREFIX})`;
if (others.length > 0) refuse(`Refused: the database holds other repos (${others.map((r) => r.name).join(", ")}). Use a throwaway one.`);

const name = `${PREFIX}${crypto.randomUUID().slice(0, 8)}`;
const root = await mkdtemp(join(tmpdir(), "ygg-stability-"));
const copy = join(root, "repo");

/** The running git or index command, for the clean-up to end. */
let child: Bun.Subprocess | undefined;

async function run(cmd: string[], what: string): Promise<string> {
  // PGAPPNAME names the child's connections, for the clean-up to end.
  const started = Bun.spawn(cmd, { cwd: join(import.meta.dir, ".."), env: { ...process.env, PGAPPNAME: name }, stdout: "pipe", stderr: "pipe" });
  child = started;
  const [out, err, code] = await Promise.all([new Response(started.stdout).text(), new Response(started.stderr).text(), started.exited]);
  if (code !== 0) throw new Error(`${what} failed (exit ${code}): ${err.trim()}`);
  return out;
}

/** Index the copy; throws unless the run indexed `expected` files: one, or all there are. */
async function index(expected: "one" | "all", ...flags: string[]): Promise<void> {
  const out = await run([process.execPath, "src/cli.ts", "index", "--no-embed", ...flags, copy, name], `indexing ${flags.join(" ")}`);
  const counts = /: (\d+)\/(\d+) files changed/.exec(out);
  if (!counts) throw new Error(`the index run did not say how many files it indexed:\n${out.trim()}`);
  const [changed, total] = [Number(counts[1]), Number(counts[2])];
  if (changed === 0 || changed !== (expected === "one" ? 1 : total)) {
    throw new Error(`the index run indexed ${changed} of ${total} files, not ${expected}: nothing was checked`);
  }
}

/**
 * An answer as the comparison sees it: its entries, each as often as it occurs. Without
 * database ids, since every re-extract makes new ones.
 */
function canonical(answer: ImpactResult): string {
  const entries = answer.affected.map((a) =>
    JSON.stringify([a.repo_name, a.file_path, a.qualified_name, a.kind, a.depth, a.edge_kind, a.resolution, a.via]),
  );
  return `${entries.length} affected\n${entries.sort().join("\n")}`;
}

const NOT_FOUND = "no symbol found";
const ask = async () => {
  const answer = await analyzeImpact(symbol, { repo: name });
  return answer ? canonical(answer) : NOT_FOUND;
};

/** Poll the symbol through `indexRun`; returns how many answers were neither the old nor the new one. */
async function check(label: string, indexRun: () => Promise<void>): Promise<number> {
  const { before, after, answers, tookMs, wrong } = await pollThrough(ask, indexRun);
  const size = (answer: string) => answer.split("\n", 1)[0];
  const wrongCount = wrong.reduce((n, w) => n + w.count, 0);
  console.log(`${label}: ${answers} answers in ${tookMs} ms, ${wrongCount} differ (before: ${size(before)}; after: ${size(after)})`);
  for (const w of wrong) console.log(`  ${w.count} × ${size(w.answer)}, ${w.firstMs}–${w.lastMs} ms`);
  if (after === NOT_FOUND) throw new Error(`the symbol is gone after the ${label}`);
  const changes = difference(before, after);
  if (changes.length > 0) console.log("  for information, the run itself changed the answer:");
  for (const line of changes.slice(0, MAX_DIFFERENCE_LINES)) console.log(`    ${line}`);
  if (changes.length > MAX_DIFFERENCE_LINES) console.log(`    and ${changes.length - MAX_DIFFERENCE_LINES} more lines`);
  return wrongCount;
}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not done after ${ms / 1000} s`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** On a connection of its own: the pool may be unusable. A child that still ran would write the repo again. */
async function deleteRepo(): Promise<void> {
  const { sql: own } = openPostgres(databaseUrl, { max: 1, connection: { statement_timeout: CLEAN_UP_MS - 1_000 } });
  await own`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${name} AND datname = current_database()`;
  await own`DELETE FROM ci_repos WHERE name = ${name}`;
  await own.end({ timeout: 1 });
}

/** End the child, delete the repo and the copy. Prints what it could not delete; false when there is any. */
async function cleanUp(): Promise<boolean> {
  child?.kill("SIGKILL");
  await child?.exited;
  const left = async (what: string, work: Promise<void>) => {
    try {
      await within(CLEAN_UP_MS, work);
      return true;
    } catch (e) {
      console.error(`Clean-up failed, left behind: ${what} (${message(e)})`);
      return false;
    }
  };
  const done = await Promise.all([
    left(`repo ${name} in the database`, deleteRepo()),
    left(`directory ${root}`, rm(root, { recursive: true, force: true })),
  ]);
  await within(CLOSE_MS, closeDb()).catch(() => {}); // the exit below closes what is left
  return done.every(Boolean);
}

let ok = false;
try {
  await run(["git", "clone", "--quiet", "--local", "--no-hardlinks", resolve(repoPath), copy], "copying the repo");
  await index("all");
  const found = await analyzeImpact(symbol, { repo: name });
  if (!found) throw new Error(`No symbol found matching: ${symbol}`);
  console.log(`${symbol} in ${found.symbol.file_path}: ${found.affected.length} affected`);
  let wrong = await check("one-file run", async () => {
    await appendFile(join(copy, found.symbol.file_path), "\n// check-index-stability\n");
    await index("one");
  });
  wrong += await check("full run", () => index("all", "--full"));
  ok = wrong === 0;
  console.log(ok ? "OK: every answer was the old or the new one" : `FAILED: ${wrong} answer(s) were neither the old nor the new one`);
} catch (e) {
  console.error(`FAILED: ${message(e)}`);
}
const clean = await cleanUp();
process.exit(ok && clean ? 0 : 1);
