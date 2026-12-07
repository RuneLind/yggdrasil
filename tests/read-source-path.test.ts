import { describe, test, expect } from "bun:test";
import { realSourcePath, resolveSourcePath, rgArgs } from "../src/mcp/server.ts";

/**
 * Regression guard for the read_source path-traversal hole: the tool used to
 * concatenate the caller-supplied path straight onto the repo root, so
 * `path: "../../../../etc/passwd"` read arbitrary files. resolveSourcePath contains
 * the path to the repo root and returns null on any escape.
 *
 * (Importing server.ts is safe: its Bun.serve bootstrap is guarded by import.meta.main.)
 */
const ROOT = "/repo/root";

describe("resolveSourcePath", () => {
  test("accepts a normal relative path", () => {
    expect(resolveSourcePath(ROOT, "src/Foo.kt")).toBe("/repo/root/src/Foo.kt");
  });

  test("accepts a deeply nested path", () => {
    expect(resolveSourcePath(ROOT, "a/b/c/D.java")).toBe("/repo/root/a/b/c/D.java");
  });

  test("allows .. that stays within the repo", () => {
    expect(resolveSourcePath(ROOT, "src/../README.md")).toBe("/repo/root/README.md");
  });

  test("rejects ../ traversal escaping the repo", () => {
    expect(resolveSourcePath(ROOT, "../../etc/passwd")).toBeNull();
  });

  test("rejects an absolute path outside the repo", () => {
    expect(resolveSourcePath(ROOT, "/etc/passwd")).toBeNull();
  });

  test("rejects a sibling-dir climb (prefix-collision guard)", () => {
    // /repo/root + ../root-secret resolves to /repo/root-secret, which shares the
    // "/repo/root" string prefix but is NOT inside the repo — must be rejected.
    expect(resolveSourcePath(ROOT, "../root-secret/file")).toBeNull();
  });

  test("rejects a path that normalizes back to the repo root itself", () => {
    expect(resolveSourcePath(ROOT, ".")).toBeNull();
  });

  test("rejects a NUL byte (would make Bun.file/fs throw instead of returning cleanly)", () => {
    expect(resolveSourcePath(ROOT, "src/" + String.fromCharCode(0) + "foo.kt")).toBeNull();
  });
});

describe("realSourcePath (symlinks)", () => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  // tmpdir() is itself a symlink on macOS (/var → /private/var), so this also
  // covers a repo root reached through a symlink.
  const repo = mkdtempSync(join(tmpdir(), "ygg-repo-"));
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/Foo.kt"), "class Foo\n");
  symlinkSync("/etc/passwd", join(repo, "src/passwd.kt"));
  symlinkSync("/etc", join(repo, "etcdir"));
  symlinkSync("Foo.kt", join(repo, "src/Alias.kt"));

  test("a regular file inside the repo resolves", async () => {
    const r = await realSourcePath(repo, "src/Foo.kt");
    expect("path" in r && r.path.endsWith("/src/Foo.kt")).toBe(true);
  });

  test("a symlink to a file inside the repo resolves", async () => {
    const r = await realSourcePath(repo, "src/Alias.kt");
    expect("path" in r && r.path.endsWith("/src/Foo.kt")).toBe(true);
  });

  test("a symlinked file pointing outside the repo is refused", async () => {
    expect(await realSourcePath(repo, "src/passwd.kt")).toEqual({ error: "escape" });
  });

  test("a symlinked directory pointing outside the repo is refused", async () => {
    expect(await realSourcePath(repo, "etcdir/passwd")).toEqual({ error: "escape" });
  });

  test("a missing file is reported as missing, a lexical escape as escape", async () => {
    expect(await realSourcePath(repo, "src/Nope.kt")).toEqual({ error: "missing" });
    expect(await realSourcePath(repo, "../../etc/passwd")).toEqual({ error: "escape" });
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("rgArgs", () => {
  test("a flag-shaped pattern is searched for, not run as a flag", () => {
    const { mkdtempSync, writeFileSync, rmSync } = require("node:fs") as typeof import("node:fs");
    const { tmpdir } = require("node:os") as typeof import("node:os");
    const { join } = require("node:path") as typeof import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "ygg-rg-"));
    writeFileSync(join(dir, "a.kt"), "val x = 1 // --pre=/bin/cat\n");
    writeFileSync(join(dir, "b.kt"), "nothing here\n");
    const args = rgArgs({ pattern: "--pre=/bin/cat", contextLines: 0, maxResults: 10 });
    expect(args.slice(-2)).toEqual(["-e", "--pre=/bin/cat"]);
    const out = Bun.spawnSync(["rg", ...args, "--", dir]).stdout.toString();
    const matches = out.split("\n").filter((l) => l.startsWith('{"type":"match"'));
    expect(matches.length).toBe(1);
    expect(matches[0]).toContain("a.kt");
    rmSync(dir, { recursive: true, force: true });
  });
});
