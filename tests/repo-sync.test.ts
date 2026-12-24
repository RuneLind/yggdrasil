import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRepoSync, runGit, type GitRunner, type IndexOutcome, type RepoSync } from "../src/sync/repo-sync.ts";
import type { SyncRepoConfig } from "../src/config.ts";
import { git } from "./helpers/git.ts";

/**
 * The repo sync against real git fixtures (a bare "remote" on disk) and a fake
 * index; no database. The advisory lock is covered by
 * tests/repo-lock.integration.test.ts, the server wiring by
 * tests/repo-sync-server.integration.test.ts.
 */

let root: string;
let remote: string;
let work: string;
let cloneDir: string;

async function commit(branch: string, file: string, content: string): Promise<string> {
  if ((await git(work, "symbolic-ref", "--short", "HEAD")) !== branch) await git(work, "checkout", "-q", branch);
  await writeFile(join(work, file), content);
  await git(work, "add", file);
  await git(work, "commit", "-q", "-m", `${branch}: ${file}`);
  await git(work, "push", "-q", "origin", branch);
  return git(work, "rev-parse", "HEAD");
}

/** A bare remote whose default branch `main` is not its alphabetically first branch (`aaa-feature`). */
async function makeRemote(dir: string): Promise<string> {
  const bare = join(dir, "remote.git");
  await git(dir, "init", "-q", "--bare", "-b", "main", bare);
  return bare;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ygg-sync-"));
  remote = await makeRemote(root);
  work = join(root, "work");
  await git(root, "clone", "-q", remote, work);
  await git(work, "symbolic-ref", "HEAD", "refs/heads/main");
  await commit("main", "Main.java", "class Main {}\n");
  await git(work, "checkout", "-q", "-b", "aaa-feature");
  await commit("aaa-feature", "Feature.java", "class Feature {}\n");
  cloneDir = join(root, "clones");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** A sync whose index records the checkout's HEAD; `gate` (when set) holds each index call. */
function fakeSync(
  repos: SyncRepoConfig[],
  opts: {
    intervalMs?: number;
    gate?: () => Promise<void>;
    outcome?: () => IndexOutcome;
    run?: GitRunner;
    gitTimeouts?: { cloneMs: number; otherMs: number };
  } = {},
) {
  const indexed = new Map<string, string>();
  let calls = 0;
  const sync: RepoSync = createRepoSync({
    repos,
    cloneDir,
    intervalMs: opts.intervalMs ?? 3_600_000,
    index: async (repo, path) => {
      calls++;
      await opts.gate?.();
      indexed.set(repo.name, await runGit(["rev-parse", "HEAD"], path));
      return opts.outcome?.() ?? { acquired: true };
    },
    indexedCommit: async (name) => indexed.get(name) ?? null,
    run: opts.run,
    gitTimeouts: opts.gitTimeouts,
  });
  return { sync, calls: () => calls };
}

describe("repo sync: checkout", () => {
  test("follows the default branch, never the alphabetically first one, across runs", async () => {
    const { sync } = fakeSync([{ name: "fx", url: remote }]);
    await sync.runOnce();
    const c1 = await git(work, "rev-parse", "main");
    expect(sync.status().fx).toMatchObject({ state: "indexed", commit: c1, settled: true });

    // The second run detaches HEAD; the third is the one a bare `git fetch origin`
    // would send to aaa-feature.
    const c2 = await commit("main", "Main.java", "class Main { void a() {} }\n");
    await sync.runOnce();
    expect(sync.status().fx.commit).toBe(c2);
    const c3 = await commit("main", "Main.java", "class Main { void b() {} }\n");
    await commit("aaa-feature", "Feature.java", "class Feature { void z() {} }\n");
    await sync.runOnce();
    expect(sync.status().fx.commit).toBe(c3);
    expect(await git(join(cloneDir, "fx"), "rev-parse", "HEAD")).toBe(c3);
  });

  test("the clone has full history", async () => {
    await commit("main", "Main.java", "class Main { int x; }\n");
    const { sync } = fakeSync([{ name: "fx", url: remote }]);
    await sync.runOnce();
    expect(await git(join(cloneDir, "fx"), "rev-list", "--count", "HEAD")).toBe("2");
  });

  test("a tree whose origin is another url is cloned again", async () => {
    const { sync } = fakeSync([{ name: "fx", url: remote }]);
    await sync.runOnce();
    const other = await makeRemote(await mkdtemp(join(root, "other-")));
    await git(work, "push", "-q", other, "main");
    const second = fakeSync([{ name: "fx", url: other }]);
    await second.sync.runOnce();
    expect(second.sync.status().fx.state).toBe("indexed");
    expect(await git(join(cloneDir, "fx"), "remote", "get-url", "origin")).toBe(other);
  });
});

describe("repo sync: recovery", () => {
  test.each([
    ["index.lock", "index.lock"],
    ["a remote-tracking ref lock", "refs/remotes/origin/main.lock"],
    ["HEAD.lock", "HEAD.lock"],
  ])("a stale %s left by a killed git does not fail the next pass", async (_label, lock) => {
    const { sync } = fakeSync([{ name: "fx", url: remote }]);
    await sync.runOnce();
    await writeFile(join(cloneDir, "fx", ".git", lock), "");
    const c2 = await commit("main", "Main.java", "class Main { void after() {} }\n");
    await sync.runOnce();
    expect(sync.status().fx).toMatchObject({ state: "indexed", commit: c2 });
    expect(await git(join(cloneDir, "fx"), "rev-parse", "HEAD")).toBe(c2);
  });

  test("follows a changed default branch, and survives the old one's deletion", async () => {
    const { sync } = fakeSync([{ name: "fx", url: remote }]);
    await sync.runOnce();
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/aaa-feature");
    await sync.runOnce();
    expect(sync.status().fx).toMatchObject({ state: "indexed", commit: await git(remote, "rev-parse", "aaa-feature") });

    await git(remote, "branch", "-D", "main");
    const c3 = await commit("aaa-feature", "Feature.java", "class Feature { void y() {} }\n");
    await sync.runOnce();
    expect(sync.status().fx).toMatchObject({ state: "indexed", commit: c3 });
  });

  test("a git command that never ends settles its repo as failed and the next repo still runs", async () => {
    const hung = "https://hangs.invalid/x.git";
    const run: GitRunner = (args, cwd, signal) => (args.includes(hung) ? new Promise(() => {}) : runGit(args, cwd, signal));
    const { sync } = fakeSync(
      [{ name: "stuck", url: hung }, { name: "fx", url: remote }],
      { run, gitTimeouts: { cloneMs: 300, otherMs: 300 } },
    );
    await sync.runOnce();
    expect(sync.status().stuck).toMatchObject({ state: "failed", settled: true, reason: "git clone timed out after 0.3 s" });
    expect(sync.status().fx.state).toBe("indexed");
    expect(sync.allSettled()).toBe(true);
  });

  test("a clone from a server that never answers is killed at the bound", async () => {
    // Accepts the connection and never writes a byte: a dead peer.
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const url = `http://127.0.0.1:${server.port}/x.git`;
      const { sync } = fakeSync([{ name: "stuck", url }, { name: "fx", url: remote }], { gitTimeouts: { cloneMs: 1_000, otherMs: 1_000 } });
      await sync.runOnce();
      expect(sync.status().stuck).toMatchObject({ state: "failed", reason: "git clone timed out after 1 s" });
      expect(sync.status().fx.state).toBe("indexed");
      await Bun.sleep(200);
      // The killed clone leaves no transport helper behind.
      const left = Bun.spawnSync(["pgrep", "-f", `127.0.0.1:${server.port}/x.git`]).stdout.toString().trim();
      expect(left).toBe("");
    } finally {
      server.stop(true);
    }
  }, 10_000);
});

describe("repo sync: stop and swap", () => {
  test("stop() while an existing clone's ls-remote hangs starts no fallback clone", async () => {
    // Accepts the connection and never writes a byte: a dead peer.
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const url = `http://127.0.0.1:${server.port}/x.git`;
    const alive = () => Bun.spawnSync(["pgrep", "-fl", `127.0.0.1:${server.port}/x.git`]).stdout.toString().trim();
    try {
      const first = fakeSync([{ name: "fx", url: remote }]);
      await first.sync.runOnce();
      await git(join(cloneDir, "fx"), "remote", "set-url", "origin", url);
      const { sync } = fakeSync([{ name: "fx", url }], { gitTimeouts: { cloneMs: 5_000, otherMs: 5_000 } });
      const pass = sync.runOnce();
      const deadline = Date.now() + 3_000;
      while (alive() === "" && Date.now() < deadline) await Bun.sleep(20);
      // ls-remote is talking to the dead peer (its transport helper names the url).
      expect(alive()).toContain("remote-http");
      sync.stop();
      await Bun.sleep(1_000);
      expect(alive()).toBe("");
      expect(existsSync(join(cloneDir, "fx.partial"))).toBe(false);
      await pass;
      expect(sync.status().fx).toMatchObject({ state: "failed", running: false });
      // The failure names the command stop() cut, not a clone after it.
      expect(sync.status().fx.reason).toMatch(/^git ls-remote failed/);
    } finally {
      Bun.spawnSync(["pkill", "-f", `127.0.0.1:${server.port}/x.git`]);
      server.stop(true);
    }
  }, 15_000);

  test("aborting a git command that has exited but is not reaped yet does not throw", async () => {
    // macOS answers EPERM for a process group of only unreaped processes, Linux signals it.
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const target = `127.0.0.1:${server.port}/x.git`;
    try {
      const abort = new AbortController();
      const failed = runGit(["ls-remote", `http://${target}`], root, abort.signal).catch((e: Error) => e.message);
      await Bun.sleep(300);
      Bun.spawnSync(["pkill", "-9", "-f", target]);
      Bun.sleepSync(50);
      abort.abort(); // bun fails the test when the abort listener throws
      expect(await failed).toMatch(/^git ls-remote failed/);
    } finally {
      server.stop(true);
    }
  }, 10_000);

  /** An ls-remote whose transport is a shell script; `id` is on the command line of git and of the script. */
  async function holdArgs(id: string, trap: string): Promise<string[]> {
    const script = join(root, `${id}.sh`);
    await writeFile(script, `${trap}\n: > ${script}.ready\nwhile :; do sleep 0.2; done\n`);
    return ["-c", "protocol.ext.allow=always", "ls-remote", `ext::sh ${script}`];
  }
  const pidsOf = (id: string) => Bun.spawnSync(["pgrep", "-f", id]).stdout.toString().split("\n").filter(Boolean).map(Number);
  /** Resolves once git and its script run; returns git's pid, which leads the group. */
  async function gitLeader(id: string): Promise<number> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const pids = pidsOf(id);
      const pgids = pids.map((p) => Number(Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(p)]).stdout.toString()));
      const leader = pids.find((p, i) => p === pgids[i]);
      if (leader !== undefined && existsSync(join(root, `${id}.sh.ready`))) return leader;
      await Bun.sleep(20);
    }
    throw new Error("git and its script never started");
  }

  test.each(["still running", "already gone"])(
    "a child that ignores SIGTERM is killed and the command settles, with git %s at the abort",
    async (gitState) => {
      const obedient = `ygg-obedient-${crypto.randomUUID()}`;
      const stubborn = `ygg-stubborn-${crypto.randomUUID()}`;
      const kill = spyOn(process, "kill");
      try {
        // Ends on SIGTERM. Its SIGKILL would be due before the stubborn one's.
        const abort1 = new AbortController();
        const run1 = runGit(await holdArgs(obedient, ""), root, abort1.signal).catch(() => "settled");
        const leader1 = await gitLeader(obedient);
        abort1.abort();
        expect(await run1).toBe("settled");

        const abort2 = new AbortController();
        const run2 = runGit(await holdArgs(stubborn, "trap '' TERM"), root, abort2.signal).catch(() => "settled");
        const leader2 = await gitLeader(stubborn);
        if (gitState === "already gone") {
          process.kill(leader2, "SIGKILL");
          const deadline = Date.now() + 5_000;
          while (pidsOf(stubborn).includes(leader2) && Date.now() < deadline) await Bun.sleep(20);
        }
        expect(pidsOf(stubborn).length).toBeGreaterThan(0);
        abort2.abort();
        expect(await Promise.race([run2, Bun.sleep(9_000).then(() => "still pending")])).toBe("settled");
        expect(pidsOf(stubborn)).toEqual([]);

        const sent = (pid: number) => kill.mock.calls.filter(([p]) => p === -pid).map(([, s]) => s);
        expect(sent(leader2)).toEqual(["SIGTERM", "SIGKILL"]);
        // Nothing after the command settled: by then the group's id may be another's.
        expect(sent(leader1)).toEqual(["SIGTERM"]);
      } finally {
        kill.mockRestore();
        for (const pid of [...pidsOf(obedient), ...pidsOf(stubborn)]) process.kill(pid, "SIGKILL");
      }
    },
    30_000,
  );

  test("no git command starts after stop(), even between two commands", async () => {
    const first = fakeSync([{ name: "fx", url: remote }]);
    await first.sync.runOnce();
    const started: string[] = [];
    let sync!: RepoSync;
    const run: GitRunner = async (args, cwd, signal) => {
      started.push(args[0]);
      const out = await runGit(args, cwd, signal);
      // ls-remote answers, but the sync stopped while it ran.
      if (args[0] === "ls-remote") sync.stop();
      return out;
    };
    sync = fakeSync([{ name: "fx", url: remote }], { run }).sync;
    await sync.runOnce();
    expect(started).toEqual(["remote", "ls-remote"]);
    expect(sync.status().fx).toMatchObject({ state: "failed", reason: "git fetch not started: the sync stopped" });
  });

  test("a fallback clone swaps the tree in without a moment where it is missing", async () => {
    const { sync } = fakeSync([{ name: "fx", url: remote }]);
    await sync.runOnce();
    const dir = join(cloneDir, "fx");
    // Untracked bulk, so deleting the old tree takes many event-loop turns.
    await mkdir(join(dir, "bulk"));
    await Promise.all(Array.from({ length: 1_500 }, (_, i) => writeFile(join(dir, "bulk", `f${i}`), "x")));
    await writeFile(join(dir, ".git", "index.lock"), "");
    let done = false;
    let polls = 0;
    let misses = 0;
    const poller = (async () => {
      while (!done) {
        polls++;
        if (!existsSync(join(dir, ".git"))) misses++;
        await new Promise((r) => setImmediate(r));
      }
    })();
    await sync.runOnce();
    done = true;
    await poller;
    expect(sync.status().fx.state).toBe("indexed");
    expect(existsSync(join(dir, "bulk"))).toBe(false);
    expect(polls).toBeGreaterThan(10);
    expect(misses).toBe(0);
    expect(existsSync(join(cloneDir, "fx.old"))).toBe(false);
  });

  test("a swap cut off between its renames is put back; a stray aside dir is deleted", async () => {
    const { sync } = fakeSync([{ name: "fx", url: remote }]);
    await sync.runOnce();
    const dir = join(cloneDir, "fx");
    await writeFile(join(dir, "marker"), "kept");
    const { rename } = await import("node:fs/promises");
    await rename(dir, join(cloneDir, "fx.old"));
    await sync.runOnce();
    expect(sync.status().fx.state).toBe("indexed");
    expect(existsSync(join(dir, "marker"))).toBe(true);
    expect(existsSync(join(cloneDir, "fx.old"))).toBe(false);

    await mkdir(join(cloneDir, "fx.old"));
    await sync.runOnce();
    expect(existsSync(join(cloneDir, "fx.old"))).toBe(false);
    expect(existsSync(join(dir, "marker"))).toBe(true);
  });
});

describe("repo sync: settling and readiness", () => {
  test("not ready until every repo settled; a failed clone settles with its reason", async () => {
    const gate = deferred();
    const { sync } = fakeSync(
      [{ name: "fx", url: remote }, { name: "gone", url: join(root, "no-such-remote.git") }],
      { gate: () => gate.promise },
    );
    const pass = sync.runOnce();
    await Bun.sleep(200);
    expect(sync.allSettled()).toBe(false);
    expect(await sync.readinessCheck.passed()).toBe(false);
    expect(sync.status().fx).toMatchObject({ state: "pending", running: true, settled: false });
    gate.resolve();
    await pass;
    expect(await sync.readinessCheck.passed()).toBe(true);
    expect(sync.status().fx.state).toBe("indexed");
    expect(sync.status().gone).toMatchObject({ state: "failed", settled: true });
    expect(sync.status().gone.reason).toMatch(/^git clone failed: /);
  });

  test("a later run that moves HEAD keeps the repo settled while it runs", async () => {
    let gate: Promise<void> | undefined;
    const { sync } = fakeSync([{ name: "fx", url: remote }], { gate: () => gate ?? Promise.resolve() });
    await sync.runOnce();
    const hold = deferred();
    gate = hold.promise;
    const c2 = await commit("main", "Main.java", "class Main { void moved() {} }\n");
    const pass = sync.runOnce();
    await Bun.sleep(200);
    expect(sync.status().fx).toMatchObject({ running: true, settled: true });
    expect(await sync.readinessCheck.passed()).toBe(true);
    hold.resolve();
    await pass;
    expect(sync.status().fx.commit).toBe(c2);
  });

  test("a lock held elsewhere or a refusing indexer settles as failed", async () => {
    const { sync } = fakeSync([{ name: "fx", url: remote }], { outcome: () => ({ acquired: false }) });
    await sync.runOnce();
    expect(sync.status().fx).toMatchObject({ state: "failed", settled: true, reason: "another session holds the repo's index lock" });

    const refusing = createRepoSync({
      repos: [{ name: "fx", url: remote }],
      cloneDir,
      intervalMs: 3_600_000,
      index: async () => {
        throw new Error("fx was indexed with extractor version 99, newer than this binary's 9: refusing to index it");
      },
      indexedCommit: async () => null,
    });
    await refusing.runOnce();
    expect(refusing.status().fx.reason).toMatch(/newer than this binary/);
    expect(refusing.allSettled()).toBe(true);
  });

  test("runs every interval until stop(), then starts no new run", async () => {
    const { sync, calls } = fakeSync([{ name: "fx", url: remote }], { intervalMs: 30 });
    sync.start();
    const deadline = Date.now() + 5_000;
    while (calls() < 2 && Date.now() < deadline) await Bun.sleep(10);
    expect(calls()).toBeGreaterThanOrEqual(2);
    sync.stop();
    await Bun.sleep(300);
    const after = calls();
    await Bun.sleep(300);
    expect(calls()).toBe(after);
  });
});
