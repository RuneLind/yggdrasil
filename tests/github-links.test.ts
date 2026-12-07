import { describe, test, expect, afterAll } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubBaseFor, githubBlobUrl, parseGithubRemote } from "../src/github-links.ts";
import { git } from "./helpers/git.ts";

describe("parseGithubRemote", () => {
  test("accepts github.com https remotes, with or without .git", () => {
    expect(parseGithubRemote("https://github.com/navikt/melosys-eessi.git")).toEqual({ owner: "navikt", repo: "melosys-eessi" });
    expect(parseGithubRemote("https://github.com/navikt/melosys-web")).toEqual({ owner: "navikt", repo: "melosys-web" });
  });

  test.each([
    "git@github.com:navikt/melosys-eessi.git",
    "https://user:token@github.com/navikt/melosys-eessi.git",
    "https://gitlab.com/navikt/x.git",
    "/srv/git/x.git",
    "https://github.com/../x.git",
  ])("gives no link for %s", (url) => {
    expect(parseGithubRemote(url)).toBeNull();
  });
});

describe("githubBlobUrl", () => {
  test("names the commit, the path under the prefix and the line range", () => {
    expect(githubBlobUrl({ owner: "navikt", repo: "x", prefix: "" }, "abc123", "src/A B.kt", 3, 9)).toBe(
      "https://github.com/navikt/x/blob/abc123/src/A%20B.kt#L3-L9",
    );
    expect(githubBlobUrl({ owner: "navikt", repo: "x", prefix: "app/" }, "abc", "Main.java", 1, 1)).toBe(
      "https://github.com/navikt/x/blob/abc/app/Main.java#L1-L1",
    );
  });
});

describe("githubBaseFor", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });
  async function repoWithRemote(remote: string | null) {
    const dir = await mkdtemp(join(tmpdir(), "ygg-links-"));
    dirs.push(dir);
    await git(dir, "init", "-q");
    if (remote) await git(dir, "remote", "add", "origin", remote);
    return dir;
  }

  test("a github https remote gives a base; a subdirectory gets its prefix", async () => {
    const dir = await repoWithRemote("https://github.com/navikt/melosys-eessi.git");
    expect(await githubBaseFor(dir)).toEqual({ owner: "navikt", repo: "melosys-eessi", prefix: "" });
    await mkdir(join(dir, "sub"));
    expect(await githubBaseFor(join(dir, "sub"))).toEqual({ owner: "navikt", repo: "melosys-eessi", prefix: "sub/" });
  });

  test("an ssh remote, no remote or a missing tree gives none", async () => {
    expect(await githubBaseFor(await repoWithRemote("git@github.com:navikt/x.git"))).toBeNull();
    expect(await githubBaseFor(await repoWithRemote(null))).toBeNull();
    expect(await githubBaseFor(join(tmpdir(), "ygg-no-such-tree"))).toBeNull();
  });
});
