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
 * transaction, before it lists the files. It steps in at the clone the same way.
 * Gated on YGGDRASIL_INTEGRATION_TESTS=1 (creates and drops a database).
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const ADMIN_URL = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;
/** The script's own bounds are 5 s for the deletes and 2 s for the pool. */
const EXIT_WITHIN_MS = 15_000;
/** postgres.js reports a terminated backend as the server's message or as the closed connection. */
const CUT = /^FAILED: .*(?:terminating connection|CONNECTION_CLOSED)/;

const SVC = "package p;\npublic class Svc {\n    public int hent() { return 1; }\n    int to() { return 2; }\n    int to(int x) { return x; }\n}\n";
const CALLER = "package p;\nclass Caller {\n    private Svc svc;\n    int first() { return svc.hent(); }\n    int second() { return svc.to(1); }\n}\n";
const LATER = CALLER.replace("Caller", "Later");

/** Runs `$CTRL/run-<n>` in the copy when index run n asks for HEAD, `$CTRL/run-0` at the clone, then the real git. */
const GIT_SHIM = `#!/bin/sh
if [ "$1 $2" = "rev-parse HEAD" ]; then
  echo x >> "$CTRL/runs"
  hook="$CTRL/run-$(wc -l < "$CTRL/runs" | tr -d ' ')"
  if [ -f "$hook" ]; then . "$hook"; fi
fi
if [ "$1" = "clone" ] && [ -f "$CTRL/run-0" ]; then . "$CTRL/run-0"; fi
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
  async function start(
    hooks: Record<number, string> = {},
    extra: Record<string, string> = {},
    command = [process.execPath, "scripts/check-index-stability.ts"],
    symbol = "p.Svc.hent",
  ) {
    const ctrl = await mkdtemp(join(dir, "ctrl-"));
    const tmp = join(ctrl, "tmp");
    await mkdir(tmp);
    await mkdir(join(ctrl, "bin"));
    await writeFile(join(ctrl, "bin", "git"), GIT_SHIM, { mode: 0o755 });
    for (const [n, hook] of Object.entries(hooks)) await writeFile(join(ctrl, `run-${n}`), hook);
    const env = childEnv({ CTRL: ctrl, REAL_GIT: Bun.which("git")!, TMPDIR: tmp, PATH: `${join(ctrl, "bin")}:${process.env.PATH}`, ...extra });
    const child: Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn(
      [...command, url, repo, symbol],
      { cwd: ROOT, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true },
    );
    let printed = "";
    const read = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      let text = "";
      for await (const chunk of stream) {
        const part = decoder.decode(chunk, { stream: true });
        text += part;
        printed += part;
      }
      return text;
    };
    const output = Promise.all([read(child.stdout), read(child.stderr)]);
    return {
      tmp,
      /** To the script alone, or to its whole process group, as a terminal does. */
      signal: (name: NodeJS.Signals, to: "script" | "group" = "group") => void process.kill(to === "group" ? -child.pid : child.pid, name),
      printed: () => printed,
      saysItEnds: () => until("the script says it ends", async () => printed.includes("ending the run and cleaning up")),
      /** The processes of this script's commands: an index run has the copy's path in its command line, a git the shim's. */
      commands: () => Bun.spawnSync(["pgrep", "-f", `${ctrl}/`]).stdout.toString().split("\n").filter(Boolean),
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

  test("fails on answers in which one overload, which nothing calls, is missing", async () => {
    const script = await start({ 2: HOLD }, {}, undefined, "p.Svc.to");
    try {
      await script.held();
      const [{ since }] = await own<{ since: Date }[]>`
        WITH gone AS (DELETE FROM ci_symbols WHERE qualified_name = 'p.Svc.to' AND start_line = 4 RETURNING id)
        SELECT clock_timestamp() AS since FROM gone`;
      // The poller asks for one overload now, so once an answer that began after the delete is in, the next lookup follows it.
      await until("impact has answered since", async () => {
        const rows = await own`
          SELECT FROM pg_stat_activity WHERE datname = ${db} AND query ILIKE '%WITH RECURSIVE impact%'
            AND query_start > ${since}::timestamptz + interval '200 ms' AND pid <> pg_backend_pid()`;
        return rows.length > 0;
      });
    } finally {
      await script.go();
    }
    const r = await script.end();
    expect(r.out).toContain("p.Svc.to in Svc.java: 1 affected by 2 overloads");
    expect(r.code, r.err).toBe(1);
    expect(r.out).toMatch(/× 1 affected, \d+–\d+ ms/);
    expect(r.out).toMatch(/FAILED: \d+ answer\(s\) were neither the old nor the new one/);
  }, 90_000);

  test("fails on a name that means several symbols", async () => {
    const r = await (await start({}, {}, undefined, "nowhere.hent")).end();
    expect(r.code, r.out).toBe(1);
    expect(r.err).toContain("nowhere.hent names several symbols: p.Svc.hent");
    expect(await repos()).toEqual([]);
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

  /** Lets a held command go on, waits until none is left that could still commit, and expects nothing left behind. */
  async function expectNothingLeft(script: Awaited<ReturnType<typeof start>>, r: { left: string[] }) {
    await script.go();
    await until("no command of the script is left", async () => script.commands().length === 0);
    await until("no index run's connection is left", async () => {
      const [row] = await own`SELECT FROM pg_stat_activity WHERE datname = ${db} AND starts_with(application_name, 'stability-')`;
      return row === undefined;
    });
    expect(await repos()).toEqual([]);
    expect(r.left).toEqual([]);
  }
  const waitsForLock = (what: string, query: string) =>
    until(what, async () => {
      const [row] = await own`SELECT FROM pg_stat_activity WHERE datname = ${db} AND wait_event_type = 'Lock' AND query ILIKE ${query}`;
      return row !== undefined;
    });
  /** Checks again and again for as long as something that must not happen would need to show. */
  const staysTrue = async (what: string, holds: () => Promise<boolean>) => {
    for (const end = performance.now() + 700; performance.now() < end; await Bun.sleep(20)) {
      if (!(await holds())) throw new Error(`no longer true: ${what}`);
    }
  };
  /** After a test that failed: the next ones need an empty database. */
  const reset = async (script: Awaited<ReturnType<typeof start>>) => {
    await script.go();
    await script.end(0);
    await until("no command of the script is left", async () => script.commands().length === 0);
    await own`DELETE FROM ci_repos`;
  };

  const BUN_RUN = [process.execPath, "run", "check:stability"];
  test.each([
    ["SIGINT", 130, "the group of bun run", "the clone", 0, BUN_RUN, "group"],
    ["SIGTERM", 143, "the script", "the first index run", 1, undefined, "script"],
    ["SIGINT", 130, "the script's group", "the one-file run", 2, undefined, "group"],
    ["SIGTERM", 143, "the script", "the one-file run", 2, undefined, "script"],
    ["SIGHUP", 129, "the group of bun run", "the full run", 3, BUN_RUN, "group"],
  ] as const)("%s exits %i: sent to %s during %s", async (signal, code, _to, _phase, hook, command, target) => {
    const script = await start({ [hook]: HOLD }, {}, command && [...command]);
    try {
      await script.held();
      expect(script.commands()).not.toEqual([]);
      script.signal(signal, target);
      const r = await script.end(EXIT_WITHIN_MS);
      await until("its commands are gone, though still held", async () => script.commands().length === 0, 3_000);
      await expectNothingLeft(script, r);
      expect(r.code, r.err).toBe(code);
      expect(r.err).toContain(`${signal}: ending the run and cleaning up`);
      expect(r.out + r.err).not.toMatch(/FAILED|left behind|OK:/);
    } finally {
      await reset(script);
    }
  }, 90_000);

  test("SIGTERM before there is a temp directory exits 143", async () => {
    let script!: Awaited<ReturnType<typeof start>>;
    const r = await own.begin(async (tx) => {
      await tx`LOCK TABLE ci_repos IN ACCESS EXCLUSIVE MODE`;
      script = await start();
      await waitsForLock("the script looks for other repos", "%NOT starts_with(name%");
      script.signal("SIGTERM");
      return script.end(EXIT_WITHIN_MS);
    });
    expect(r.code, r.err).toBe(143);
    expect(r.err).not.toMatch(/FAILED|left behind/);
    await expectNothingLeft(script, r);
  }, 90_000);

  test("a signal while the first index run commits leaves nothing behind", async () => {
    // Every commit now sleeps 100 ms while it holds the lock on the log. SIGTERM cuts a backend's own sleep
    // short, but not its wait for that lock, so other sessions that commit all the time keep the run's
    // commit going after the signal.
    await admin(`ALTER DATABASE ${db} SET commit_delay = 100000`);
    await admin(`ALTER DATABASE ${db} SET commit_siblings = 0`);
    const { sql: busy } = openPostgres(url, { max: 3, onnotice: () => {} });
    let running = true;
    const commits = Array.from({ length: 3 }, async () => {
      while (running) await busy`SELECT pg_logical_emit_message(true, 'busy', 'x')`;
    });
    const script = await start();
    try {
      await until("the first index run commits", async () => {
        const [row] = await own`
          SELECT FROM pg_stat_activity
          WHERE datname = ${db} AND starts_with(application_name, 'stability-') AND state = 'active' AND query ILIKE 'commit%'`;
        return row !== undefined;
      });
      script.signal("SIGTERM");
      const r = await script.end(EXIT_WITHIN_MS);
      await expectNothingLeft(script, r);
      expect(r.code, r.err).toBe(143);
    } finally {
      running = false;
      await Promise.all(commits);
      await busy.end({ timeout: 5 });
      await admin(`ALTER DATABASE ${db} RESET ALL`);
      await reset(script);
    }
  }, 90_000);

  test("a connection of the index run that outlives the wait for it is named as left behind", async () => {
    // The first run's transaction is open, so the delete finds no repo. A stopped backend stands in for one
    // that cannot end yet, such as one waiting for the log in its commit. Needs a superuser, as in CI.
    const script = await start({ 1: HOLD });
    let stopped: { pid: number; application_name: string } | undefined;
    const kill = (signal: "STOP" | "CONT", pid: number) => own.unsafe(`COPY (SELECT) TO PROGRAM 'cat > /dev/null; kill -${signal} ${Number(pid)}'`);
    try {
      await script.held();
      [stopped] = await own<{ pid: number; application_name: string }[]>`
        SELECT pid, application_name FROM pg_stat_activity
        WHERE datname = ${db} AND starts_with(application_name, 'stability-') AND state = 'idle in transaction'`;
      await kill("STOP", stopped!.pid);
      script.signal("SIGTERM");
      const r = await script.end(EXIT_WITHIN_MS);
      expect(await own`SELECT FROM pg_stat_activity WHERE pid = ${stopped!.pid}`).toHaveLength(1);
      expect(r.err).toContain(`left behind: repo ${stopped!.application_name} in the database (`);
      expect(r.out).toBe(""); // not the server's warning either
      expect(r.code, r.err).toBe(143);
    } finally {
      if (stopped) await kill("CONT", stopped.pid);
      await reset(script);
    }
  }, 90_000);

  test("a signal keeps its exit code when the clean-up fails, and what is left is named", async () => {
    const script = await start({ 2: HOLD });
    try {
      await script.held();
      const [name] = await repos();
      const r = await own.begin(async (tx) => {
        await tx`LOCK TABLE ci_edges IN ACCESS EXCLUSIVE MODE`; // the delete waits for it until it gives up
        script.signal("SIGTERM");
        return script.end(EXIT_WITHIN_MS);
      });
      expect(r.err).toContain(`left behind: repo ${name} in the database`);
      expect(r.code, r.err).toBe(143);
      expect(await repos()).toEqual([name]);
    } finally {
      await reset(script);
    }
  }, 90_000);

  test("a signal between two commands starts no further one", async () => {
    // The clone has ended, but something it started still holds its output open, so the script waits.
    const script = await start({ 0: `echo $$ > "$CTRL/clone"; (${HOLD.trim()}) &\n"$REAL_GIT" "$@"; exit\n` });
    try {
      await script.held();
      const pid = Number(await Bun.file(join(script.tmp, "..", "clone")).text());
      // Gone or a zombie.
      await until("the clone has ended", async () => /^(Z|$)/.test(Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim()));
      await own.begin(async (tx) => {
        await tx`LOCK TABLE ci_repos IN ACCESS EXCLUSIVE MODE`; // keeps the clean-up from ending
        script.signal("SIGTERM");
        await waitsForLock("the clean-up deletes the repo", "DELETE FROM ci_repos%");
        await script.go();
        await until("the clone's output is closed", async () => script.commands().length === 0);
        await staysTrue("no index run starts", async () => script.commands().length === 0);
      });
      const r = await script.end(EXIT_WITHIN_MS);
      await expectNothingLeft(script, r);
      expect(r.code, r.err).toBe(143);
      expect(r.err).not.toMatch(/FAILED|left behind/);
    } finally {
      await reset(script);
    }
  }, 90_000);

  test("signals during the final clean-up: one clean-up, and the first signal's exit code", async () => {
    const script = await start({ 2: HOLD });
    try {
      await script.held();
      await own.begin(async (tx) => {
        await tx`LOCK TABLE ci_edges IN ACCESS EXCLUSIVE MODE`; // the delete waits for it too
        await tx`SELECT pg_terminate_backend(${await waitingPoller()}::int)`;
        await waitsForLock("the final clean-up deletes the repo", "DELETE FROM ci_repos%");
        script.signal("SIGTERM");
        await script.saysItEnds();
        script.signal("SIGINT");
        await staysTrue("one clean-up runs", async () => {
          const deletes = await own`SELECT FROM pg_stat_activity WHERE datname = ${db} AND query ILIKE 'DELETE FROM ci_repos%'`;
          return deletes.length === 1;
        });
      });
      const r = await script.end(EXIT_WITHIN_MS);
      await expectNothingLeft(script, r);
      expect(r.code, r.err).toBe(143);
      expect(r.err).not.toContain("left behind");
    } finally {
      await reset(script);
    }
  }, 90_000);

  test("a signal after the last index run prints no result", async () => {
    // Run 3 waits at its first edge until the test has asked for the lock, which it gets when run 3 commits.
    const script = await start({ 3: HOLD });
    const gate = 7316;
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    try {
      await script.held();
      await own.unsafe(`
        CREATE FUNCTION gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${gate}); RETURN NEW; END $$;
        CREATE TRIGGER gate BEFORE INSERT ON ci_edges FOR EACH ROW EXECUTE FUNCTION gate()`);
      let locked: Promise<unknown> | undefined;
      await own.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${gate})`;
        await script.go();
        await waitsForLock("run 3 is at its first edge", "%INSERT INTO ci_edges%");
        locked = own.begin(async (other) => {
          await other`LOCK TABLE ci_edges IN ACCESS EXCLUSIVE MODE`;
          await released;
        });
        await waitsForLock("the test asks for the lock", "LOCK TABLE ci_edges%");
      });
      await waitingPoller();
      await until("run 3 has ended", async () => script.commands().length === 0);
      await own.begin(async (tx) => {
        await tx`LOCK TABLE ci_repos IN SHARE MODE`; // the delete waits, impact does not
        script.signal("SIGTERM");
        await waitsForLock("the clean-up deletes the repo", "DELETE FROM ci_repos%");
        release();
        await locked;
        await staysTrue("no result is printed", async () => !script.printed().includes("full run"));
      });
      const r = await script.end(EXIT_WITHIN_MS);
      await expectNothingLeft(script, r);
      expect(r.code, r.err).toBe(143);
      expect(r.out).toContain("one-file run: ");
      expect(r.out + r.err).not.toMatch(/full run|FAILED|OK:/);
    } finally {
      release();
      await own`DROP FUNCTION IF EXISTS gate CASCADE`;
      await reset(script);
    }
  }, 90_000);
});
