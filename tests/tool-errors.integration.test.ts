import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import type { Subprocess } from "bun";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_DATABASE_URL } from "../src/db/postgres-connection.ts";
import { childEnv } from "./helpers/child-env.ts";
import { createFixtureRepo, type FixtureRepo } from "./helpers/fixture-repo.ts";
import { git } from "./helpers/git.ts";

/**
 * Which answers carry the protocol's error mark, over HTTP: a call that could not be
 * answered does, "nothing found" does not. Gated on YGGDRASIL_INTEGRATION_TESTS=1.
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const SVC = "src/main/java/p/Svc.java";
const NAME = "p.Svc.hent";

describe.skipIf(!RUN)("the error mark", () => {
  let repo: FixtureRepo;
  /** Indexed, and its tree deleted since. */
  let gone: FixtureRepo;
  let server: Subprocess;
  let base = "";
  let session = "";
  let requests = 0;

  async function rpc(method: string, params: object) {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++requests, method, params }),
    });
    session ||= res.headers.get("mcp-session-id") ?? "";
    const data = (await res.text()).split("\n").find((l) => l.startsWith("data:"))!;
    return JSON.parse(data.slice(5)).result;
  }
  const call = async (name: string, args: object) => {
    const { content, isError } = await rpc("tools/call", { name, arguments: args });
    return { text: content[0].text as string, isError: isError === true };
  };

  beforeAll(async () => {
    const source = { [SVC]: "package p;\npublic class Svc {\n    int hent() { return 1; }\n}\n" };
    repo = await createFixtureRepo(source);
    gone = await createFixtureRepo(source);
    await git(repo.path, "init", "-q", "-b", "main");
    await rm(gone.path, { recursive: true });
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    base = `http://127.0.0.1:${probe.port}`;
    await probe.stop(true);
    server = Bun.spawn([process.execPath, join(ROOT, "src/mcp/server.ts")], {
      cwd: ROOT,
      env: childEnv({ DATABASE_URL: process.env.DATABASE_URL || DEFAULT_DATABASE_URL, YGGDRASIL_PORT: new URL(base).port }),
      stdout: "ignore",
      stderr: "inherit",
    });
    for (let i = 0; !(await fetch(`${base}/api/live`).catch(() => null))?.ok; i++) {
      if (i > 300) throw new Error("the server did not start");
      await Bun.sleep(50);
    }
    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  }, 60_000);

  afterAll(async () => {
    server?.kill("SIGKILL");
    await server?.exited;
    await repo?.cleanup();
    await gone?.cleanup();
  });

  /** The other arguments each tool with a `repo` argument needs. */
  const WITH_REPO: Record<string, object> = {
    search: { query: "hent" },
    symbol_context: { qualified_name: NAME },
    impact: { qualified_name: NAME },
    detect_changes: {},
    analyze_ticket: { ticket: "hent" },
    file_outline: { path: SVC },
    read_source: { path: SVC },
    search_pattern: { pattern: "hent" },
    list_files: {},
  };

  test("every tool with a `repo` argument marks an unknown repo", async () => {
    const { tools } = await rpc("tools/list", {});
    const names = tools.filter((t: any) => t.inputSchema.properties?.repo).map((t: any) => t.name);
    expect(names.sort()).toEqual(Object.keys(WITH_REPO).sort());
    const answers = await Promise.all(names.map(async (n: string) => [n, await call(n, { ...WITH_REPO[n], repo: "no-such-repo" })]));
    expect(answers).toEqual(names.map((n: string) => [n, { text: "Repository not found: no-such-repo", isError: true }]));
  });

  const failures: [what: string, tool: string, args: object, text: RegExp][] = [
    ["a line where no overload starts", "impact", { qualified_name: NAME, line: 9 }, /does not start on line 9/],
    ["a line where no overload starts", "symbol_context", { qualified_name: NAME, line: 9 }, /does not start on line 9/],
    ["a bad ref", "detect_changes", { ref: "no-such-ref" }, /no-such-ref/],
    ["a missing file", "file_outline", { path: "nope.java" }, /^File not found/],
    ["a missing file", "read_source", { path: "nope.java" }, /^File not found/],
    ["a path outside the repo", "read_source", { path: "../x" }, /^Path escapes/],
    ["a line past the end", "read_source", { path: SVC, start_line: 99 }, /past the end/],
    ["a range that ends before it starts", "read_source", { path: SVC, start_line: 3, end_line: 2 }, /is before start_line/],
    ["a broken pattern", "search_pattern", { pattern: "(" }, /^ripgrep error/],
    ["a missing tree", "read_source", { path: SVC }, /^Source tree of .* is missing/],
    ["a missing tree", "search_pattern", { pattern: "x" }, /^Source tree of .* is missing/],
    ["a missing tree", "detect_changes", {}, /^Source tree of .* is missing/],
  ];
  test.each(failures)("%s is marked: %s %j", async (what, tool, args, text) => {
    const r = await call(tool, { ...args, repo: what === "a missing tree" ? gone.name : repo.name });
    expect(r.text).toMatch(text);
    expect(r.isError).toBe(true);
  });

  const answers: [string, object, RegExp][] = [
    ["impact", { qualified_name: "noSuchThing" }, /^No symbol found/],
    ["symbol_context", { qualified_name: "noSuchThing" }, /^No symbol found/],
    ["impact", { qualified_name: "nowhere.hent" }, /"candidates"/],
    ["symbol_context", { qualified_name: "nowhere.hent" }, /"candidates"/],
    ["search_pattern", { pattern: "zzqqzz" }, /^No matches found/],
    ["list_files", { pattern: "*.zzz" }, /^No files found/],
  ];
  test.each(answers)("nothing found is not marked: %s %j", async (tool, args, text) => {
    const r = await call(tool, { ...args, repo: repo.name });
    expect(r.text).toMatch(text);
    expect(r.isError).toBe(false);
  });
});
