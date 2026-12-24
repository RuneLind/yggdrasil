import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inTransaction, sql } from "../src/db/connection.ts";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";
import { indexRepo, ExtractorVersionAheadError, EXTRACTOR_VERSION } from "../src/indexer/index.ts";
import { analyzeImpact } from "../src/search/impact.ts";
import { childEnv } from "./helpers/child-env.ts";
import { createFixtureRepo } from "./helpers/fixture-repo.ts";
import { git } from "./helpers/git.ts";
import { pausingProxy } from "./helpers/pausing-proxy.ts";

/**
 * An index run is one transaction and each of the five readers reads one snapshot:
 * - both work on a pool of one connection, where a query outside the transaction would hang;
 * - a run that commits between a reader's lookup and its next query does not change its answer;
 * - a run that fails, refuses or loses its connection leaves the old index as it was;
 * - two runs of one repo at once leave no symbol twice;
 * - a run that waited for another reads the tree after the wait;
 * - from 50 changed files on, a run refreshes the statistics, which waits for another such run.
 * Gated on YGGDRASIL_INTEGRATION_TESTS=1.
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const URL_ = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;

const SVC = "src/main/java/p/Svc.java";
const CALLER = "src/main/java/p/Caller.java";
const svc = (body = "return 1;") => `package p;

public class Svc {
    /** Fetches the frobnicated treatment. */
    public int hentFrobnikert() { ${body} }

    int helper() { return 2; }
}
`;
const caller = (names: string[]) => `package p;

class Caller {
    private Svc svc;

${names.map((n) => `    int ${n}() { return svc.hentFrobnikert(); }\n`).join("")}}
`;

const READERS = [
  // [tool, arguments, the text of the first query after the lookup]
  ["impact", { qualified_name: "p.Svc.hentFrobnikert" }, "WITH RECURSIVE impact"],
  ["symbol_context", { qualified_name: "p.Svc.hentFrobnikert" }, "ci_edges"],
  ["detect_changes", {}, "WITH RECURSIVE impact"],
  ["analyze_ticket", { ticket: "hentFrobnikert" }, "ci_edges"],
  ["file_outline", { path: SVC }, "WHERE file_id ="],
] as const;

/** Run tests/helpers/run-reader.ts and return its answer's JSON text. */
async function runReader(reader: string, args: object, env: Record<string, string>): Promise<string> {
  const child = Bun.spawn([process.execPath, join(ROOT, "tests/helpers/run-reader.ts"), reader, JSON.stringify(args)], {
    cwd: ROOT,
    // No embedding model: analyze_ticket finds the symbol by name, and loading the model sometimes crashes.
    env: childEnv({ DATABASE_URL: URL_, YGGDRASIL_OFFLINE_MODELS: "1", YGGDRASIL_MODEL_CACHE: join(tmpdir(), "ygg-no-model"), ...env }),
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(timer);
  if (child.exitCode !== 0) throw new Error(`${reader} ended with ${child.exitCode ?? child.signalCode}\n${out}\n${err}`);
  return out.trimEnd().split("\n").at(-1)!;
}

/** A fixture tree, committed to git, as a repo config; `cleanup` drops it from the database too. */
async function gitFixture() {
  const path = await mkdtemp(join(tmpdir(), "ygg-atomic-"));
  const name = `itest-atomic-${crypto.randomUUID().slice(0, 8)}`;
  const write = async (files: Record<string, string>) => {
    await mkdir(join(path, "src/main/java/p"), { recursive: true });
    for (const [rel, text] of Object.entries(files)) await writeFile(join(path, rel), text);
  };
  await write({ [SVC]: svc(), [CALLER]: caller(["first", "second"]) });
  await git(path, "init", "-q", "-b", "main");
  await git(path, "add", "-A");
  await git(path, "commit", "-q", "-m", "c0");
  return {
    name,
    path,
    write,
    config: { name, path, languages: ["java"], exclude: [] as string[] },
    async cleanup() {
      await sql`DELETE FROM ci_repos WHERE name = ${name}`;
      await rm(path, { recursive: true, force: true });
    },
  };
}

/** Every row the index holds for a repo, ids and timestamps included. */
async function dump(name: string): Promise<string> {
  const files = sql`(SELECT f.id FROM ci_files f JOIN ci_repos r ON r.id = f.repo_id WHERE r.name = ${name})`;
  const symbols = sql`(SELECT id FROM ci_symbols WHERE file_id IN ${files})`;
  return JSON.stringify([
    await sql`SELECT * FROM ci_repos WHERE name = ${name}`,
    await sql`SELECT * FROM ci_files WHERE id IN ${files} ORDER BY id`,
    await sql`SELECT * FROM ci_symbols WHERE file_id IN ${files} ORDER BY id`,
    await sql`SELECT * FROM ci_edges WHERE source_id IN ${symbols} ORDER BY id`,
    await sql`SELECT * FROM ci_call_sites WHERE file_id IN ${files} ORDER BY id`,
    await sql`SELECT * FROM ci_import_map WHERE file_id IN ${files} ORDER BY id`,
  ]);
}

describe.skipIf(!RUN)("a pool with one connection", () => {
  let repo: Awaited<ReturnType<typeof gitFixture>>;
  beforeAll(async () => {
    repo = await gitFixture();
  });
  afterAll(() => repo.cleanup());

  test("an index run completes, new repo and full re-index", async () => {
    const env = { YGGDRASIL_DB_POOL_MAX: "1" };
    const first = JSON.parse(await runReader("index", { config: repo.config, options: { skipEmbeddings: true } }, env));
    expect(first).toMatchObject({ changedFiles: 2, totalFiles: 2 });
    const full = JSON.parse(await runReader("index", { config: repo.config, options: { skipEmbeddings: true, full: true } }, env));
    expect(full).toMatchObject({ changedFiles: 2, totalSymbols: first.totalSymbols, totalEdges: first.totalEdges });
  }, 60_000);

  test.each(READERS.map((r) => [r[0], r[1]] as const))("%s answers as on the default pool", async (reader, args) => {
    await repo.write({ [SVC]: svc() });
    await indexRepo(repo.config, { skipEmbeddings: true });
    await repo.write({ [SVC]: svc("return 3;") }); // an uncommitted change, for detect_changes
    const full = { ...args, repo: repo.name };
    const one = await runReader(reader, full, { YGGDRASIL_DB_POOL_MAX: "1" });
    expect(one).toMatch(/Caller|helper/); // not only the question's own words
    expect(one).toBe(await runReader(reader, full, {}));
  }, 60_000);
});

describe.skipIf(!RUN)("an index run that commits in the middle of a reader", () => {
  test.each(READERS)("%s: the answer is the one from before the run", async (reader, args, marker) => {
    const repo = await gitFixture();
    const proxy = await pausingProxy(URL_, marker);
    try {
      await indexRepo(repo.config, { skipEmbeddings: true });
      await repo.write({ [SVC]: svc("return 3;") });
      const full = { ...args, repo: repo.name };
      const before = await runReader(reader, full, {});

      const paused = runReader(reader, full, { DATABASE_URL: proxy.url });
      await Promise.race([proxy.reached, paused]);
      await repo.write({ [SVC]: svc("return 3;").replace("int helper", "int renamedHelper"), [CALLER]: caller(["third"]) });
      await indexRepo(repo.config, { skipEmbeddings: true });
      proxy.release();

      const answer = await paused;
      expect(await runReader(reader, full, {})).not.toBe(before); // the run did change the answer
      expect(answer).toBe(before);
    } finally {
      proxy.release();
      proxy.close();
      await repo.cleanup();
    }
  }, 90_000);
});

describe.skipIf(!RUN)("a run that does not finish", () => {
  let repo: Awaited<ReturnType<typeof gitFixture>>;
  let before: string;
  beforeAll(async () => {
    repo = await gitFixture();
    await indexRepo(repo.config, { skipEmbeddings: true });
    before = await dump(repo.name);
    await repo.write({ [SVC]: svc("return helper();"), "src/main/java/p/New.java": "package p;\nclass New {}\n" });
    await rm(join(repo.path, CALLER));
  });
  afterAll(() => repo.cleanup());

  test("one that throws after Phase 1 writes nothing, full or incremental", async () => {
    for (const full of [false, true]) {
      const run = indexRepo(repo.config, { skipEmbeddings: true, full, afterExtract: () => Promise.reject(new Error("halfway")) });
      await expect(run).rejects.toThrow("halfway");
      expect(await dump(repo.name)).toBe(before);
    }
  });

  test("the first run of a new repo that throws leaves no repo row", async () => {
    const name = `${repo.name}-new`;
    const run = indexRepo({ ...repo.config, name }, { skipEmbeddings: true, afterExtract: () => Promise.reject(new Error("halfway")) });
    await expect(run).rejects.toThrow("halfway");
    expect(await sql`SELECT 1 FROM ci_repos WHERE name = ${name}`).toHaveLength(0);
  });

  test("one whose connection is cut writes nothing, and the process and its pool go on", async () => {
    const run = indexRepo(repo.config, {
      skipEmbeddings: true,
      afterExtract: async () => {
        const [{ pid }] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        const { sql: other } = openPostgres(URL_, { max: 1 });
        await other`SELECT pg_terminate_backend(${pid})`;
        await other.end();
        await Bun.sleep(200); // the run goes on after its connection is gone
      },
    });
    await expect(run).rejects.toThrow();
    await Bun.sleep(200);
    expect(await dump(repo.name)).toBe(before);
  });

  test("a newer stored extractor version refuses and writes nothing", async () => {
    await sql`UPDATE ci_repos SET extractor_version = ${EXTRACTOR_VERSION + 1} WHERE name = ${repo.name}`;
    try {
      const ahead = await dump(repo.name);
      await expect(indexRepo(repo.config, { skipEmbeddings: true, full: true })).rejects.toBeInstanceOf(ExtractorVersionAheadError);
      expect(await dump(repo.name)).toBe(ahead);
    } finally {
      await sql`UPDATE ci_repos SET extractor_version = ${EXTRACTOR_VERSION} WHERE name = ${repo.name}`;
    }
  });

  test("the next run completes, and one after it with nothing changed keeps every symbol and edge", async () => {
    const done = await indexRepo(repo.config, { skipEmbeddings: true });
    expect(done).toMatchObject({ totalFiles: 2, changedFiles: 2 });
    const rows = JSON.parse(await dump(repo.name));
    expect(await indexRepo(repo.config, { skipEmbeddings: true })).toMatchObject({ changedFiles: 0 });
    expect(JSON.parse(await dump(repo.name)).slice(1)).toEqual(rows.slice(1));
  });
});

describe.skipIf(!RUN)("the server stopped in the middle of an index run", () => {
  test("SIGTERM exits 0 within the pool's 5 s, and the old index stays", async () => {
    const repo = await gitFixture();
    let child: Bun.Subprocess<"pipe", "pipe", "inherit"> | undefined;
    try {
      await indexRepo(repo.config, { skipEmbeddings: true });
      const before = await dump(repo.name);
      await repo.write({ [SVC]: svc("return 3;") });
      const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
      const port = String(probe.port);
      probe.stop(true);
      child = Bun.spawn([process.execPath, join(ROOT, "tests/helpers/link-server.ts")], {
        cwd: ROOT, env: childEnv({ DATABASE_URL: URL_, YGGDRASIL_PORT: port }), stdin: "pipe", stdout: "pipe", stderr: "inherit",
      });
      child.stdin.write(`index ${repo.name} ${repo.path} pause\n`);
      child.stdin.flush();
      const decoder = new TextDecoder();
      let out = "";
      let signalled = 0;
      for await (const chunk of child.stdout) {
        out += decoder.decode(chunk);
        if (!signalled && out.includes("paused")) {
          signalled = performance.now();
          child.kill("SIGTERM");
        }
      }
      await child.exited;
      expect(signalled).toBeGreaterThan(0);
      expect(child.exitCode).toBe(0);
      expect(performance.now() - signalled).toBeLessThan(8_000);
      expect(await dump(repo.name)).toBe(before);
      expect(await indexRepo(repo.config, { skipEmbeddings: true })).toMatchObject({ changedFiles: 1 }); // the lock is free
    } finally {
      child?.kill("SIGKILL");
      await repo.cleanup();
    }
  }, 60_000);
});

describe.skipIf(!RUN)("statistics during a run", () => {
  const files = (n: number, v = 0) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`C${i}.java`, `package p;\nclass C${i} { int m() { return ${v}; } }\n`]));

  test("a run of 50 changed files locks and analyses every table, and waits for another run's lock; one of 49 does neither", async () => {
    const repo = await createFixtureRepo(files(50), ["java"]);
    const { sql: other } = openPostgres(URL_, { max: 1, onnotice: () => {} });
    const session = await other.reserve();
    const index = (afterExtract?: () => Promise<void>) =>
      indexRepo({ name: repo.name, path: repo.path, languages: ["java"], exclude: [] }, { skipEmbeddings: true, afterExtract });
    const change = async (n: number, v: number) => {
      for (const [f, text] of Object.entries(files(n, v))) await writeFile(join(repo.path, f), text);
    };
    const analysed = async () =>
      (await sql`SELECT c.relname FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
        WHERE l.pid = pg_backend_pid() AND l.mode = 'ShareUpdateExclusiveLock' AND c.relkind = 'r'`).length;
    try {
      const locked: number[] = [];
      for (const n of [49, 50]) {
        await change(n, n);
        await index(async () => void locked.push(await analysed()));
      }
      expect(locked).toEqual([0, 12]);

      // Another large run in progress holds this lock until it commits.
      await session`BEGIN`;
      await session`LOCK TABLE ci_repos IN SHARE UPDATE EXCLUSIVE MODE`;
      await change(49, 1);
      const small = index();
      expect(await Promise.race([small, Bun.sleep(10_000).then(() => "waited")])).toMatchObject({ changedFiles: 49 });
      await change(50, 2);
      let settled = false;
      const large = index().finally(() => (settled = true));
      await Bun.sleep(1_000);
      expect(settled).toBe(false);
      await session`COMMIT`;
      expect(await large).toMatchObject({ changedFiles: 50 });
    } finally {
      await session`ROLLBACK`;
      session.release();
      await other.end();
      await repo.cleanup();
    }
  }, 60_000);
});

describe.skipIf(!RUN)("what one run records", () => {
  test("last_commit is the HEAD the files were read at, and indexed_at is after a wait for the lock", async () => {
    const repo = await gitFixture();
    const { sql: other } = openPostgres(URL_, { max: 1 });
    try {
      const head = await git(repo.path, "rev-parse", "HEAD");
      const lock = await other.reserve();
      await lock`SELECT pg_advisory_lock(hashtext(${`yggdrasil:${repo.name}`}::text))`;
      const run = indexRepo(repo.config, {
        skipEmbeddings: true,
        // The checkout moves on while the run extracts.
        afterExtract: async () => void (await git(repo.path, "commit", "-q", "--allow-empty", "-m", "c1")),
      });
      await Bun.sleep(700);
      const [{ now }] = await lock<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      await lock`SELECT pg_advisory_unlock(hashtext(${`yggdrasil:${repo.name}`}::text))`;
      lock.release();
      await run;
      const [row] = await sql`SELECT last_commit, indexed_at FROM ci_repos WHERE name = ${repo.name}`;
      expect(row.last_commit).toBe(head);
      expect(row.indexed_at.getTime()).toBeGreaterThanOrEqual(now.getTime());
      const files = await sql`SELECT f.indexed_at FROM ci_files f JOIN ci_repos r ON r.id = f.repo_id WHERE r.name = ${repo.name}`;
      for (const f of files) expect(f.indexed_at.getTime()).toBeGreaterThanOrEqual(now.getTime());
    } finally {
      await other.end();
      await repo.cleanup();
    }
  }, 30_000);
});

describe.skipIf(!RUN)("two runs of one repo at once", () => {
  test("leave no symbol twice", async () => {
    const files = (v: number) =>
      Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`C${i}.java`, `package p;\nclass C${i} { int m() { return ${v}; } }\n`]));
    const repo = await createFixtureRepo(files(0), ["java"]);
    try {
      for (let v = 1; v <= 3; v++) {
        for (const [f, text] of Object.entries(files(v))) await writeFile(join(repo.path, f), text);
        await Promise.all([repo.reindex(), repo.reindex()]);
        const twice = await sql`
          SELECT s.qualified_name FROM ci_symbols s JOIN ci_files f ON f.id = s.file_id JOIN ci_repos r ON r.id = f.repo_id
          WHERE r.name = ${repo.name} GROUP BY f.id, s.qualified_name, s.start_line HAVING count(*) > 1`;
        expect(twice).toHaveLength(0);
      }
    } finally {
      await repo.cleanup();
    }
  }, 30_000);
});

describe.skipIf(!RUN)("a run that waited for another", () => {
  /** What the index says about the tree, without ids and times. */
  const content = async (name: string) => ({
    repo: await sql`SELECT last_commit FROM ci_repos WHERE name = ${name}`,
    files: await sql`
      SELECT f.path, f.content_hash, f.link_commit, f.package_name FROM ci_files f JOIN ci_repos r ON r.id = f.repo_id
      WHERE r.name = ${name} ORDER BY f.path`,
    symbols: await sql`
      SELECT f.path, s.qualified_name, s.kind, s.start_line, s.end_line, s.signature
      FROM ci_symbols s JOIN ci_files f ON f.id = s.file_id JOIN ci_repos r ON r.id = f.repo_id
      WHERE r.name = ${name} ORDER BY f.path, s.start_line, s.qualified_name, s.kind`,
    edges: await sql`
      SELECT a.qualified_name AS source, b.qualified_name AS target, e.kind, e.line, e.resolution
      FROM ci_edges e JOIN ci_symbols a ON a.id = e.source_id JOIN ci_symbols b ON b.id = e.target_id
        JOIN ci_files f ON f.id = a.file_id JOIN ci_repos r ON r.id = f.repo_id
      WHERE r.name = ${name} ORDER BY source, target, e.kind, e.line`,
  });

  test("reads the tree as it is once it has the lock, not as it was when it began to wait", async () => {
    const repo = await gitFixture();
    const clean = `${repo.name}-clean`;
    const key = `yggdrasil:${repo.name}`;
    const locked = Promise.withResolvers<void>();
    const treeChanged = Promise.withResolvers<void>();
    try {
      await indexRepo(repo.config, { skipEmbeddings: true });

      // Run A: indexRepo joins this transaction, so A has the lock before it reads the tree.
      const a = inTransaction(async () => {
        await sql`SELECT pg_advisory_xact_lock(hashtext(${key}::text))`;
        locked.resolve();
        await treeChanged.promise;
        return indexRepo(repo.config, { skipEmbeddings: true });
      });
      await Promise.race([locked.promise, a]);
      const b = indexRepo(repo.config, { skipEmbeddings: true });
      const waiting = async () =>
        (await sql`
          SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND objid::bigint = hashtext(${key}::text)::bigint & 4294967295`).length > 0;
      while (!(await waiting())) await Bun.sleep(20); // the test's time limit ends a wait that never starts

      await repo.write({ [CALLER]: caller(["third"]), "src/main/java/p/New.java": caller(["added"]).replace("class Caller", "class New") });
      await git(repo.path, "add", "-A");
      await git(repo.path, "commit", "-q", "-m", "c1");
      treeChanged.resolve();

      expect(await a).toMatchObject({ totalFiles: 3, changedFiles: 2 });
      const result = await b;
      await indexRepo({ ...repo.config, name: clean }, { skipEmbeddings: true });
      expect(await content(repo.name)).toEqual(await content(clean));
      expect(result).toMatchObject({ totalFiles: 3, changedFiles: 0 });
    } finally {
      treeChanged.resolve();
      await sql`DELETE FROM ci_repos WHERE name = ${clean}`;
      await repo.cleanup();
    }
  }, 30_000);
});

describe.skipIf(!RUN)("impact's order", () => {
  test("entries that tie are ordered by qualified name, then file, whatever their ids", async () => {
    const names = ["zeta", "alpha", "mid", "beta", "omega", "gamma"];
    const repo = await createFixtureRepo({ [SVC]: svc(), [CALLER]: caller(names) }, ["java"]);
    try {
      for (let i = 0; i < 3; i++) {
        const { affected } = (await analyzeImpact("p.Svc.hentFrobnikert", { repo: repo.name }))!;
        expect(affected.map((a) => a.qualified_name)).toEqual(names.toSorted().map((n) => `p.Caller.${n}`));
        await repo.reindex({ [CALLER]: caller(names) + "\n".repeat(i + 1) }); // new ids
      }
    } finally {
      await repo.cleanup();
    }
  }, 30_000);
});
