import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import type { Subprocess } from "bun";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";
import { childEnv } from "./helpers/child-env.ts";
import { git } from "./helpers/git.ts";

/**
 * `bun run check:stability` itself, on a small repo and a database of its own. Each test
 * steps in at one of its three index runs (1 the first, 2 the one-file run, 3 the full
 * run), through a `git` on the path: an index run asks git for HEAD inside its
 * transaction, before it lists the files.
 * Gated on YGGDRASIL_INTEGRATION_TESTS=1 (creates and drops a database).
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const ADMIN_URL = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;
/** The script's own bounds are 5 s for the deletes and 2 s for the pool. */
const EXIT_WITHIN_MS = 15_000;
/** postgres.js reports a terminated backend as the server's message or as the closed connection. */
const CUT = /^FAILED: .*(?:terminating connection|CONNECTION_CLOSED)/;

const SVC = "package p;\npublic class Svc {\n    public int hent() { return 1; }\n}\n";
const CALLER = "package p;\nclass Caller {\n    private Svc svc;\n    int first() { return svc.hent(); }\n}\n";
const LATER = CALLER.replace("Caller", "Later");

/** Runs `$CTRL/run-<n>` in the copy when index run n asks for HEAD, then the real git. */
const GIT_SHIM = `#!/bin/sh
if [ "$1 $2" = "rev-parse HEAD" ]; then
  echo x >> "$CTRL/runs"
  hook="$CTRL/run-$(wc -l < "$CTRL/runs" | tr -d ' ')"
  if [ -f "$hook" ]; then . "$hook"; fi
fi
exec "$REAL_GIT" "$@"
`;
/** Holds the index run until the test writes `go`; at most 60 s, should the test die. */
const HOLD = `echo $PPID > "$CTRL/pid"; touch "$CTRL/held"; i=0; while [ ! -e "$CTRL/go" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done\n`;

async function until<T>(what: string, probe: () => Promise<T | undefined | false>, ms = 20_000): Promise<T> {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const got = await probe();
    if (got) return got;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting until ${what}`);
}

describe.skipIf(!RUN)("check-index-stability", () => {
  const db = `ygg_stability_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const at = new URL(ADMIN_URL);
  at.pathname = `/${db}`;
  const url = at.toString();
  let dir: string;
  let repo: string;
  let own: ReturnType<typeof openPostgres>["sql"];

  const admin = async (statement: string) => {
    const { sql } = openPostgres(ADMIN_URL, { max: 1, onnotice: () => {} });
    await sql.unsafe(statement).finally(() => sql.end({ timeout: 5 }));
  };

  /** Start the script with `hooks` at its index runs (by number) and `extra` environment variables. */
  async function start(hooks: Record<number, string> = {}, extra: Record<string, string> = {}) {
    const ctrl = await mkdtemp(join(dir, "ctrl-"));
    const tmp = join(ctrl, "tmp");
    await mkdir(tmp);
    await mkdir(join(ctrl, "bin"));
    await writeFile(join(ctrl, "bin", "git"), GIT_SHIM, { mode: 0o755 });
    for (const [n, hook] of Object.entries(hooks)) await writeFile(join(ctrl, `run-${n}`), hook);
    const env = childEnv({ CTRL: ctrl, REAL_GIT: Bun.which("git")!, TMPDIR: tmp, PATH: `${join(ctrl, "bin")}:${process.env.PATH}`, ...extra });
    const child: Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn(
      [process.execPath, "scripts/check-index-stability.ts", url, repo, "p.Svc.hent"],
      { cwd: ROOT, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return {
      tmp,
      /** Whether the held index run's process lives. */
      async indexRunLives() {
        const pid = Number(await Bun.file(join(ctrl, "pid")).text());
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      },
      held: () => until("the index run is held", () => Bun.file(join(ctrl, "held")).exists()),
      go: () => writeFile(join(ctrl, "go"), ""),
      /** The outcome; a script still alive after `ms` is killed and has no exit code. */
      async end(ms = 60_000) {
        const alive = setTimeout(() => child.kill("SIGKILL"), ms);
        const [out, err] = await output;
        await child.exited;
        clearTimeout(alive);
        return { code: child.exitCode, out, err, left: await readdir(tmp) };
      },
    };
  }

  const repos = async () => (await own<{ name: string }[]>`SELECT name FROM ci_repos`).map((r) => r.name);

  /** The script's own backend, once its `impact` query waits for a lock; the index run's has the repo's lock. */
  const waitingPoller = () =>
    until("impact waits for the lock", async () => {
      const [row] = await own<{ pid: number }[]>`
        SELECT pid FROM pg_stat_activity a
        WHERE datname = ${db} AND wait_event_type = 'Lock' AND query ILIKE '%WITH RECURSIVE impact%'
          AND NOT EXISTS (SELECT FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'advisory')`;
      return row?.pid;
    });

  beforeAll(async () => {
    await admin(`CREATE DATABASE ${db}`);
    const migrate = Bun.spawn([process.execPath, "scripts/migrate.ts"], { cwd: ROOT, env: childEnv({ DATABASE_URL: url }), stdout: "ignore", stderr: "pipe" });
    const err = await new Response(migrate.stderr).text();
    if ((await migrate.exited) !== 0) throw new Error(err);
    own = openPostgres(url, { max: 4, onnotice: () => {} }).sql;
    dir = await mkdtemp(join(tmpdir(), "ygg-stability-test-"));
    repo = join(dir, "repo");
    await mkdir(repo);
    await writeFile(join(repo, "Svc.java"), SVC);
    await writeFile(join(repo, "Caller.java"), CALLER);
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-q", "-m", "one");
  }, 60_000);

  afterAll(async () => {
    await own?.end({ timeout: 5 });
    await admin(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 60_000);

  test("passes on a run that keeps the answer, and cleans up", async () => {
    const r = await (await start()).end();
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("OK: every answer was the old or the new one");
    expect(r.out).not.toContain("changed the answer");
    expect(r.left).toEqual([]);
    expect(await repos()).toEqual([]);
  }, 90_000);

  test("refuses the database DB_URL names behind another DATABASE_URL, and one that holds another repo", async () => {
    const named = await (await start({}, { DATABASE_URL: "postgresql://u:p@h.invalid:1/d", DB_URL: url })).end();
    expect(named.code, named.out).toBe(2);
    expect(named.err).toContain("this is the database DB_URL already names");
    await own`INSERT INTO ci_repos (name, path) VALUES ('other', '/nowhere')`;
    const holds = await (await start()).end().finally(() => own`DELETE FROM ci_repos`);
    expect(holds.code, holds.out).toBe(2);
    expect(holds.err).toContain("the database holds other repos (other)");
  }, 90_000);

  test("prints a caller that a run adds, and passes", async () => {
    const r = await (await start({ 3: `cat > Later.java <<'JAVA'\n${LATER}JAVA\n` })).end();
    expect(r.out).toContain("full run: ");
    expect(r.out).toContain("0 differ (before: 1 affected; after: 2 affected)");
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).toMatch(/^    \+ .*"p\.Later\.first"/m);
  }, 90_000);

  test("fails when a run indexed no changed file", async () => {
    const r = await (await start({ 2: `"$REAL_GIT" checkout -q -- .\n` })).end();
    expect(r.code, r.out).toBe(1);
    expect(r.err).toContain("the index run indexed 0 of 2 files, not one");
    expect(r.left).toEqual([]);
    expect(await repos()).toEqual([]);
  }, 90_000);

  test("fails on an answer that is neither the old nor the new one", async () => {
    const script = await start({ 2: HOLD });
    try {
      await script.held();
      const [{ since }] = await own<{ since: Date }[]>`WITH gone AS (DELETE FROM ci_edges) SELECT clock_timestamp() AS since`;
      // An `impact` that began after the delete has been answered: another query follows it on its connection.
      const began = await until("impact runs again", async () => {
        const [row] = await own<{ pid: number; query_start: Date }[]>`
          SELECT pid, query_start FROM pg_stat_activity
          WHERE datname = ${db} AND query ILIKE '%WITH RECURSIVE impact%' AND query_start > ${since} AND pid <> pg_backend_pid()`;
        return row;
      });
      await until("it has answered", async () => {
        const [row] = await own`SELECT FROM pg_stat_activity WHERE pid = ${began.pid} AND query_start > ${began.query_start}`;
        return row !== undefined;
      });
    } finally {
      await script.go();
    }
    const r = await script.end();
    expect(r.code, r.err).toBe(1);
    expect(r.out).toMatch(/× 0 affected, \d+–\d+ ms/);
    expect(r.out).toMatch(/FAILED: \d+ answer\(s\) were neither the old nor the new one/);
  }, 90_000);

  test("exits with the error, cleaned up, when its connection is cut in the middle of a query", async () => {
    const script = await start({ 2: HOLD });
    try {
      await script.held();
      expect(await script.indexRunLives()).toBe(true);
      await own.begin(async (tx) => {
        await tx`LOCK TABLE ci_edges IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_terminate_backend(${await waitingPoller()}::int)`;
      });
      const r = await script.end(EXIT_WITHIN_MS);
      expect(r.code, "still alive").toBe(1);
      expect(r.err).toMatch(CUT);
      expect(r.err).not.toContain("left behind");
      expect(await script.indexRunLives()).toBe(false);
      expect(r.left).toEqual([]);
      expect(await repos()).toEqual([]);
    } finally {
      await script.go();
    }
  }, 90_000);

  test("deletes the repo also when the index run is in the middle of a long statement", async () => {
    // The new file's row is written before anything that locks ci_edges.
    const script = await start({ 2: `cat > Later.java <<'JAVA'\n${LATER}JAVA\n${HOLD}` });
    try {
      await script.held();
      await own.unsafe(`
        CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(30); RETURN NEW; END $$;
        CREATE TRIGGER slow BEFORE INSERT ON ci_files FOR EACH ROW EXECUTE FUNCTION slow()`);
      await script.go();
      await until("the index run is in the statement", async () => {
        const [row] = await own`SELECT FROM pg_stat_activity WHERE datname = ${db} AND wait_event = 'PgSleep'`;
        return row !== undefined;
      });
      await own.begin(async (tx) => {
        await tx`LOCK TABLE ci_edges IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_terminate_backend(${await waitingPoller()}::int)`;
      });
      const r = await script.end(EXIT_WITHIN_MS);
      expect(r.code, "still alive").toBe(1);
      expect(r.err).not.toContain("left behind");
      expect(await repos()).toEqual([]);
    } finally {
      await script.go();
      await own`DROP FUNCTION IF EXISTS slow CASCADE`;
    }
  }, 90_000);

  test("names the repo and the directory it could not delete", async () => {
    const script = await start({ 2: HOLD });
    try {
      await script.held();
      const [name] = await repos();
      const [copy] = await readdir(script.tmp);
      const r = await own.begin(async (tx) => {
        await tx`LOCK TABLE ci_edges IN ACCESS EXCLUSIVE MODE`; // the delete waits for it too
        await chmod(script.tmp, 0o555);
        await tx`SELECT pg_terminate_backend(${await waitingPoller()}::int)`;
        return script.end(EXIT_WITHIN_MS);
      });
      expect(r.code, "still alive").toBe(1);
      expect(r.err).toMatch(CUT);
      expect(r.err).toContain(`left behind: repo ${name} in the database`);
      expect(r.err).toContain(`left behind: directory ${join(script.tmp, copy)}`);
      expect(r.left).toEqual([copy]);
      expect(await repos()).toEqual([name]);
    } finally {
      await chmod(script.tmp, 0o755);
      await script.go();
      await own`DELETE FROM ci_repos`;
    }
  }, 90_000);
});
