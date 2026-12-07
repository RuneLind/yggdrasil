import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";
import { EXTRACTOR_VERSION } from "../src/indexer/index.ts";
import { git } from "./helpers/git.ts";

/**
 * The server with a repo sync (tests/helpers/sync-server.ts) on a fresh database
 * and a local fixture remote: readiness waits for the first index and then stays
 * 200 while a later run moves HEAD; the run is incremental; list_repos and
 * /health show the sync state; a missing tree and a newer stored extractor
 * version are reported. Gated on YGGDRASIL_INTEGRATION_TESTS=1.
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const ADMIN_URL = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;

function urlFor(db: string): string {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${db}`;
  return u.toString();
}

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

async function withDb<T>(url: string, fn: (sql: ReturnType<typeof openPostgres>["sql"]) => Promise<T>): Promise<T> {
  const { sql } = openPostgres(url, { max: 1, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function until(cond: () => Promise<boolean>, ms: number, what: string) {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(50);
  }
}

describe.skipIf(!RUN)("server with a repo sync", () => {
  const db = `ygg_sync_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  let root: string;
  let work: string;
  let child: Subprocess<"ignore", "pipe", "inherit">;
  let stdout = "";
  let session = "";

  async function push(file: string, content: string): Promise<string> {
    await writeFile(join(work, file), content);
    await git(work, "add", file);
    await git(work, "commit", "-q", "-m", file);
    await git(work, "push", "-q", "origin", "main");
    return git(work, "rev-parse", "HEAD");
  }

  async function mcp(body: unknown) {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify(body),
    });
    if (!session) session = res.headers.get("mcp-session-id") ?? "";
    const text = await res.text();
    const data = text.split("\n").find((l) => l.startsWith("data:"));
    return data ? JSON.parse(data.slice(5)) : null;
  }
  let nextId = 10;
  const tool = async (name: string, args: Record<string, unknown> = {}): Promise<string> =>
    (await mcp({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } })).result.content[0].text;
  const repoRow = async () => JSON.parse(await tool("list_repos")).find((r: any) => r.name === "fixture");

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "ygg-sync-server-"));
    const remote = join(root, "remote.git");
    await git(root, "init", "-q", "--bare", "-b", "main", remote);
    work = join(root, "work");
    await git(root, "clone", "-q", remote, work);
    await git(work, "symbolic-ref", "HEAD", "refs/heads/main");
    await writeFile(join(work, "B.java"), "package p;\nclass B { void b() {} }\n");
    await git(work, "add", "B.java");
    await push("A.java", "package p;\nclass A { void a() { new B().b(); } }\n");

    await withDb(ADMIN_URL, (sql) => sql.unsafe(`CREATE DATABASE ${db}`));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== "DATABASE_URL" && k !== "DB_URL" && !k.startsWith("YGGDRASIL_")) env[k] = v;
    }
    Object.assign(env, { DATABASE_URL: urlFor(db) });
    const migrate = Bun.spawnSync([process.execPath, join(ROOT, "scripts/migrate.ts")], { cwd: ROOT, env, stdout: "ignore", stderr: "inherit" });
    if (migrate.exitCode !== 0) throw new Error("migrate failed");

    child = Bun.spawn([process.execPath, join(ROOT, "tests/helpers/sync-server.ts")], {
      cwd: ROOT,
      env: {
        ...env,
        YGGDRASIL_PORT: String(port),
        FIXTURE_REMOTE: remote,
        FIXTURE_CLONE_DIR: join(root, "clones"),
        FIXTURE_INTERVAL_MS: "300",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) stdout += decoder.decode(chunk);
    })();
    await until(async () => (await fetch(`${base}/api/live`).catch(() => null))?.ok === true, 30_000, "/api/live");
  }, 60_000);

  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child?.exited;
    await withDb(ADMIN_URL, (sql) => sql.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`));
    await rm(root, { recursive: true, force: true });
  });

  test("ready once the repo is indexed at HEAD; list_repos and /health show it", async () => {
    await until(async () => (await fetch(`${base}/api/ready`)).status === 200, 30_000, "ready");
    await mcp({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    });
    const row = await repoRow();
    expect(row.last_commit).toBe(await git(work, "rev-parse", "HEAD"));
    expect(row.sync).toMatchObject({ state: "indexed", settled: true });
    expect(row.total_symbols).toBeGreaterThan(0);
    const health = await (await fetch(`${base}/health`)).json();
    expect(health.repos.fixture.state).toBe("indexed");
  }, 40_000);

  test("a later run that moves HEAD keeps /api/ready at 200 and re-indexes incrementally", async () => {
    const before = stdout.length;
    const c2 = await push("A.java", "package p;\nclass A { void a() { new B().b(); } void c() {} }\n");
    const statuses: number[] = [];
    await until(async () => {
      statuses.push((await fetch(`${base}/api/ready`)).status);
      return (await repoRow()).last_commit === c2;
    }, 20_000, "index at the new commit");
    expect(new Set(statuses)).toEqual(new Set([200]));
    expect(stdout.slice(before)).toContain("Indexed fixture: 1/2 files changed");
  }, 30_000);

  test("a newer stored extractor version: the run refuses, the repo shows failed, readiness stays", async () => {
    await withDb(urlFor(db), (sql) => sql`UPDATE ci_repos SET extractor_version = ${EXTRACTOR_VERSION + 1} WHERE name = 'fixture'`);
    try {
      await until(async () => (await repoRow()).sync.state === "failed", 10_000, "failed state");
      expect((await repoRow()).sync.reason).toMatch(/newer than this binary's/);
      expect((await fetch(`${base}/api/ready`)).status).toBe(200);
    } finally {
      await withDb(urlFor(db), (sql) => sql`UPDATE ci_repos SET extractor_version = ${EXTRACTOR_VERSION} WHERE name = 'fixture'`);
    }
  }, 20_000);

  test("read_source and search_pattern say a repo's tree is missing", async () => {
    await withDb(urlFor(db), (sql) => sql`INSERT INTO ci_repos (name, path) VALUES ('ghost', ${join(root, "no-such-tree")})`);
    expect(await tool("read_source", { repo: "ghost", path: "A.java" })).toBe("Source tree of ghost is missing on this server");
    expect(await tool("search_pattern", { repo: "ghost", pattern: "class" })).toBe("Source tree of ghost is missing on this server");
    const all = JSON.parse(await tool("search_pattern", { pattern: "class A" }));
    expect(all.matches.map((m: any) => m.repo)).toEqual(["fixture"]);
    expect(all.missing_trees).toEqual(["Source tree of ghost is missing on this server"]);
    // A fixture remote on disk is not github.com: no link, plain numbered lines.
    expect(await tool("read_source", { repo: "fixture", path: "B.java", start_line: 2, end_line: 2 })).toBe("2: class B { void b() {} }");
  });

  test("SIGTERM exits 0 promptly and starts no further run", async () => {
    const t0 = Date.now();
    child.kill("SIGTERM");
    await child.exited;
    expect(child.signalCode).toBeNull();
    expect(child.exitCode).toBe(0);
    expect(Date.now() - t0).toBeLessThan(6_000);
  }, 10_000);
});
