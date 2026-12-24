import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";
import { childEnv } from "./helpers/child-env.ts";
import { git } from "./helpers/git.ts";

/**
 * github.com links on tool results, on a fresh database per describe:
 * - during a re-index paused after Phase 1, and after a run that fails there, every item
 *   and link is the old index's, and opens lines holding the symbol at the commit it names;
 * - with the source tree gone, search results still carry links;
 * - a sync repo whose first clone failed on a fresh database is reported as a
 *   missing tree with the sync's reason, not as an unknown repo.
 * Gated on YGGDRASIL_INTEGRATION_TESTS=1.
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const ADMIN_URL = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;
const SVC = "src/main/java/p/Svc.java";
const CALLER = "src/main/java/p/Caller.java";
const CALLER_SRC = "package p;\n\nclass Caller {\n    int call() { return new Svc().target(); }\n}\n";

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

async function until(cond: () => boolean | Promise<boolean>, ms: number, what: string) {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(50);
  }
}

/** A scratch database with the schema, and the server entry `helper` on it. */
function serverHarness(helper: string, extraEnv: () => Record<string, string>) {
  const db = `ygg_links_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const port = freePort();
  const h = {
    base: `http://127.0.0.1:${port}`,
    child: null as Subprocess<"pipe", "pipe", "inherit"> | null,
    stdout: "",
    session: "",
    nextId: 10,
    env: {} as Record<string, string>,
    async start() {
      await withDb(ADMIN_URL, (sql) => sql.unsafe(`CREATE DATABASE ${db}`));
      const env = (h.env = childEnv({ DATABASE_URL: urlFor(db) }));
      const migrate = Bun.spawnSync([process.execPath, join(ROOT, "scripts/migrate.ts")], { cwd: ROOT, env, stdout: "ignore", stderr: "inherit" });
      if (migrate.exitCode !== 0) throw new Error("migrate failed");
      await h.spawn();
    },
    /** Start the server process on the database, with a new MCP session. */
    async spawn() {
      const env = h.env;
      h.session = "";
      h.child = Bun.spawn([process.execPath, join(ROOT, helper)], {
        cwd: ROOT,
        env: { ...env, YGGDRASIL_PORT: String(port), ...extraEnv() },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      });
      (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of h.child!.stdout) h.stdout += decoder.decode(chunk);
      })();
      await until(async () => (await fetch(`${h.base}/api/live`).catch(() => null))?.ok === true, 30_000, "/api/live");
      await h.mcp({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      });
    },
    async kill() {
      const c = h.child;
      if (c && c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
      await c?.exited;
    },
    async stop() {
      await h.kill();
      await withDb(ADMIN_URL, (sql) => sql.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`));
    },
    async mcp(body: unknown) {
      const res = await fetch(`${h.base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(h.session ? { "mcp-session-id": h.session } : {}),
        },
        body: JSON.stringify(body),
      });
      if (!h.session) h.session = res.headers.get("mcp-session-id") ?? "";
      const text = await res.text();
      const data = text.split("\n").find((l) => l.startsWith("data:"));
      return data ? JSON.parse(data.slice(5)) : null;
    },
    async call(name: string, args: Record<string, unknown> = {}): Promise<{ content: { text: string }[]; isError?: boolean }> {
      return (await h.mcp({ jsonrpc: "2.0", id: h.nextId++, method: "tools/call", params: { name, arguments: args } })).result;
    },
    async tool(name: string, args: Record<string, unknown> = {}): Promise<string> {
      return (await h.call(name, args)).content[0].text;
    },
  };
  return h;
}

const svc = (pad: number) => `package p;

public class Svc {
${"    int pad() { return 0; }\n".repeat(pad)}
    public int target() { return helper(); }

    int helper() { return 1; }

    int twice() { return 2; }
    int twice(int x) { return x; }
}
`;

/** A git work tree with a github.com origin, indexed through `h`'s stdin indexer. */
function linkRepo(h: ReturnType<typeof serverHarness>) {
  const r = {
    work: "",
    async init(work: string) {
      r.work = work;
      await mkdir(join(work, "src/main/java/p"), { recursive: true });
      await git(work, "init", "-q", "-b", "main");
      await git(work, "remote", "add", "origin", "https://github.com/acme/demo.git");
      await writeFile(join(work, CALLER), CALLER_SRC);
      await r.commit(svc(0));
    },
    async commit(content: string): Promise<string> {
      await writeFile(join(r.work, SVC), content);
      await git(r.work, "add", "-A");
      await git(r.work, "commit", "-q", "-m", "change");
      return git(r.work, "rev-parse", "HEAD");
    },
    /** Send an index line; resolve when the helper prints `until`. */
    async index(mode: "run" | "pause" | "fail", until_: string) {
      const from = h.stdout.length;
      h.child!.stdin.write(`index demo ${r.work} ${mode}\n`);
      h.child!.stdin.flush();
      await until(() => h.stdout.slice(from).includes(until_), 30_000, `index ${mode} → ${until_}`);
    },
    /** Every item from symbol_context on p.Svc.target and p.Caller.call, and search "target" and "call". */
    async items(): Promise<any[]> {
      const items: any[] = [];
      for (const qn of ["p.Svc.target", "p.Caller.call"]) {
        const ctx = JSON.parse(await h.tool("symbol_context", { qualified_name: qn }));
        items.push(ctx.symbol, ...Object.values(ctx).filter(Array.isArray).flat());
      }
      for (const query of ["target", "call"]) items.push(...JSON.parse(await h.tool("search", { query })));
      return items;
    },
    async linkedItems(): Promise<any[]> {
      return (await r.items()).filter((i) => i.github_url);
    },
    /** Links whose start line, read at the commit they name, does not hold the symbol's name. */
    async wrongLinks(items: any[], tree = r.work): Promise<string[]> {
      const wrong: string[] = [];
      for (const i of items) {
        const m = /^https:\/\/github\.com\/acme\/demo\/blob\/([0-9a-f]{40})\/(.+)#L(\d+)-L(\d+)$/.exec(i.github_url);
        if (!m || m[1] !== i.commit) {
          wrong.push(`malformed ${i.github_url}`);
          continue;
        }
        const lines = (await git(tree, "show", `${m[1]}:${m[2]}`)).split("\n");
        if (!lines[Number(m[3]) - 1]?.includes(i.name)) wrong.push(`${i.name} at ${i.github_url}: ${lines[Number(m[3]) - 1]}`);
      }
      return wrong;
    },
  };
  return r;
}

describe.skipIf(!RUN)("github.com links pair lines with their commit", () => {
  const h = serverHarness("tests/helpers/link-server.ts", () => ({}));
  const repo = linkRepo(h);
  let root: string;
  let work: string;
  const commit = repo.commit;
  const index = repo.index;
  const linkedItems = repo.linkedItems;
  const wrongLinks = (items: any[], tree: string) => repo.wrongLinks(items, tree);

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "ygg-links-"));
    work = join(root, "work");
    await repo.init(work);
    await h.start();
    await index("run", "done");
  }, 60_000);

  afterAll(async () => {
    await h.stop();
    await rm(root, { recursive: true, force: true });
  });

  test("while a re-index is paused after Phase 1, readers see the old index; the new one once it is done", async () => {
    const c1 = await git(work, "rev-parse", "HEAD");
    const before = await repo.items();
    const c2 = await commit(svc(5));
    await index("pause", "paused");
    try {
      const items = await repo.items();
      expect(items).toEqual(before);
      expect(new Set(items.map((i) => i.commit))).toEqual(new Set([c1]));
      expect(await wrongLinks(items, work)).toEqual([]);
    } finally {
      const from = h.stdout.length;
      h.child!.stdin.write("resume\n");
      h.child!.stdin.flush();
      await until(() => h.stdout.slice(from).includes("done"), 30_000, "resumed run done");
    }
    const after = await linkedItems();
    expect(new Set(after.map((i) => i.commit))).toEqual(new Set([c2]));
    expect(await wrongLinks(after, work)).toEqual([]);
  }, 60_000);

  test("a run that fails after Phase 1 leaves the old index and its links", async () => {
    const before = await repo.items();
    await commit(svc(9));
    await index("fail", "failed: injected failure");
    const items = await linkedItems();
    expect(items.length).toBeGreaterThan(0);
    expect(items).toEqual(before);
    expect(await wrongLinks(items, work)).toEqual([]);
  }, 60_000);

  test("read_source never links an inverted range and refuses one past the end of the file", async () => {
    const lineCount = (await git(work, "show", `HEAD:${SVC}`)).split("\n").length;
    const past = await h.tool("read_source", { repo: "demo", path: SVC, start_line: 100, end_line: 99999 });
    expect(past).toBe(`Line 100 is past the end of demo/${SVC} (${lineCount} lines)`);

    const all = await h.tool("read_source", { repo: "demo", path: SVC, start_line: 2, end_line: 99999 });
    expect(all).toMatch(new RegExp(`^commit: [0-9a-f]{40}\ngithub_url: \\S+#L2-L${lineCount}\n\n2: `));
    expect(all.trimEnd().split("\n").at(-1)).toBe(`${lineCount}: }`);

    const inverted = await h.tool("read_source", { repo: "demo", path: SVC, start_line: 5, end_line: 4 });
    expect(inverted).toBe("end_line 4 is before start_line 5");

    // The last line is readable on its own; the line after it is refused without a link.
    const last = await h.tool("read_source", { repo: "demo", path: SVC, start_line: lineCount });
    expect(last).toMatch(new RegExp(`#L${lineCount}-L${lineCount}\n\n${lineCount}: }$`));
    const after = await h.tool("read_source", { repo: "demo", path: SVC, start_line: lineCount + 1 });
    expect(after).toBe(`Line ${lineCount + 1} is past the end of demo/${SVC} (${lineCount} lines)`);
  });

  test("read_source keeps the last line of a file with no final newline", async () => {
    const path = "NoFinalNewline.txt";
    await writeFile(join(work, path), "first\nlast");
    try {
      const out = await h.tool("read_source", { repo: "demo", path });
      expect(out).toMatch(/#L1-L2\n\n1: first\n2: last$/);
    } finally {
      await rm(join(work, path));
    }
  });

  test("read_source refuses a fractional line number", async () => {
    const res = await h.mcp({
      jsonrpc: "2.0", id: h.nextId++, method: "tools/call",
      params: { name: "read_source", arguments: { repo: "demo", path: SVC, start_line: 1.5 } },
    });
    expect(JSON.stringify(res)).not.toContain("1.5:");
    expect(res.result?.isError ?? res.error !== undefined).toBe(true);
  });

  test("after a restart with the source tree gone, search results keep correct links", async () => {
    await index("run", "done");
    const head = await git(work, "rev-parse", "HEAD");
    const kept = join(root, "kept");
    await rename(work, kept);
    // A new process: nothing cached from the tree that was there.
    await h.kill();
    await h.spawn();
    try {
      const results = JSON.parse(await h.tool("search", { query: "target" }));
      const target = results.find((r: any) => r.name === "target");
      expect(target.github_url).toBe(`https://github.com/acme/demo/blob/${head}/${SVC}#L${target.start_line}-L${target.end_line}`);
      expect(await wrongLinks([target], kept)).toEqual([]);
    } finally {
      await rename(kept, work);
    }
  }, 60_000);
});

describe.skipIf(!RUN)("links in a work tree with local changes", () => {
  const h = serverHarness("tests/helpers/link-server.ts", () => ({}));
  const repo = linkRepo(h);
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "ygg-links-dirty-"));
    await repo.init(join(root, "work"));
    // An untracked file the indexer never reads, as on a laptop clone.
    await writeFile(join(repo.work, ".fnr-guard.json"), "{}\n");
    await h.start();
    await repo.index("run", "done");
  }, 60_000);

  afterAll(async () => {
    await h.stop();
    await rm(root, { recursive: true, force: true });
  });

  test("an untracked file outside the index leaves every link in place", async () => {
    const head = await git(repo.work, "rev-parse", "HEAD");
    const results = JSON.parse(await h.tool("search", { query: "target" }));
    const target = results.find((r: any) => r.name === "target");
    expect(target.github_url).toBe(`https://github.com/acme/demo/blob/${head}/${SVC}#L${target.start_line}-L${target.end_line}`);
    expect(await repo.wrongLinks(await repo.linkedItems())).toEqual([]);
  });

  test.each(["impact", "symbol_context"])("%s: candidates carry the link of their symbol, entries in `overloads` none", async (name) => {
    const head = await git(repo.work, "rev-parse", "HEAD");
    const { candidates } = JSON.parse(await h.tool(name, { qualified_name: "nowhere.target" }));
    expect(candidates).toHaveLength(1);
    const [from, to] = candidates[0].lines.split("-");
    expect(candidates[0]).toMatchObject({ commit: head, github_url: `https://github.com/acme/demo/blob/${head}/${SVC}#L${from}-L${to}` });

    const { overloads } = JSON.parse(await h.tool(name, { qualified_name: "p.Svc.twice" }));
    expect(overloads).toHaveLength(2);
    expect(overloads.filter((o: object) => "commit" in o || "github_url" in o)).toEqual([]);
  });

  test("a tracked file with an uncommitted edit loses its links; the others keep theirs", async () => {
    await writeFile(join(repo.work, CALLER), "\n\n\n" + CALLER_SRC);
    try {
      await repo.index("run", "done");
      const items = await repo.items();
      const call = items.filter((i) => i.name === "call");
      const target = items.filter((i) => i.name === "target");
      expect(call.length).toBeGreaterThan(0);
      expect(call.filter((i) => i.github_url)).toEqual([]);
      expect(target.length).toBeGreaterThan(0);
      expect(target.every((i) => i.github_url)).toBe(true);
      expect(await repo.wrongLinks(items.filter((i) => i.github_url))).toEqual([]);
    } finally {
      await git(repo.work, "checkout", "--", CALLER);
    }
  }, 60_000);
});

describe.skipIf(!RUN)("a revert after a failed run", () => {
  const h = serverHarness("tests/helpers/link-server.ts", () => ({}));
  const repo = linkRepo(h);
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "ygg-links-revert-"));
    await repo.init(join(root, "work"));
    await h.start();
    await repo.index("run", "done");
  }, 60_000);

  afterAll(async () => {
    await h.stop();
    await rm(root, { recursive: true, force: true });
  });

  test("a tree back at the content of the last good run gets that content's links at the new commit", async () => {
    await repo.commit(svc(5));
    await repo.index("run", "done");
    await repo.commit(svc(9));
    await repo.index("fail", "failed: injected failure");
    const revert = await repo.commit(svc(5));
    await repo.index("run", "done");
    const items = await repo.linkedItems();
    expect(items.find((i) => i.name === "target")?.commit).toBe(revert);
    expect(await repo.wrongLinks(items)).toEqual([]);
  }, 60_000);
});

describe.skipIf(!RUN)("a sync repo whose first clone failed on a fresh database", () => {
  let root: string;
  const h = serverHarness("tests/helpers/sync-server.ts", () => ({
    FIXTURE_REMOTE: join(root, "no-such-remote.git"),
    FIXTURE_CLONE_DIR: join(root, "clones"),
    FIXTURE_INTERVAL_MS: "600000",
  }));

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "ygg-links-sync-"));
    await h.start();
    await until(async () => (await (await fetch(`${h.base}/health`)).json()).repos?.fixture?.state === "failed", 30_000, "sync failed");
  }, 60_000);

  afterAll(async () => {
    await h.stop();
    await rm(root, { recursive: true, force: true });
  });

  test("read_source and search_pattern name the missing tree and the sync's reason", async () => {
    const missing = /^Source tree of fixture is missing on this server \(sync failed: .*no-such-remote\.git.*\)$/;
    expect(await h.tool("read_source", { repo: "fixture", path: "A.java" })).toMatch(missing);
    expect(await h.tool("search_pattern", { repo: "fixture", pattern: "class" })).toMatch(missing);
    // No `repo`, and no other tree to search: an error too.
    const none = await h.call("search_pattern", { pattern: "class" });
    expect(none.content[0].text).toMatch(missing);
    expect(none.isError).toBe(true);
  });

  test("a repo named like an Object prototype key is not a sync repo", async () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(await h.tool("read_source", { repo: name, path: "A.java" })).toBe(`Repository not found: ${name}`);
      expect(await h.tool("search_pattern", { repo: name, pattern: "class" })).toBe(`Repository not found: ${name}`);
    }
  });
});
