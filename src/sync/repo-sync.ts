import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Subprocess } from "bun";
import type { Sql } from "postgres";
import type { SyncRepoConfig } from "../config.ts";
import type { ReadinessCheck } from "../mcp/server.ts";
import { forgetGithubBase } from "../github-links.ts";

/**
 * The server's own repo sync (`YGGDRASIL_REPOS`): clone each listed public repo
 * anonymously, index it under an advisory lock, and repeat every interval.
 */

export interface RepoSyncStatus {
  /** `pending` until the first run ends; then the outcome of the latest run. */
  state: "pending" | "indexed" | "failed";
  /** True once a run has ended for this repo in this process; never goes back. */
  settled: boolean;
  running: boolean;
  /** HEAD of the checkout the latest successful run indexed. */
  commit?: string;
  /** Why the latest run failed. */
  reason?: string;
  last_run_at?: string;
  last_duration_ms?: number;
}

export interface RepoSync {
  /** Wait for the database, run once, then every interval. Returns at once. */
  start(): void;
  /** Clear the timer, start no new run, kill running git commands. */
  stop(): void;
  /** One pass over every repo; resolves when it ends. A pass already running makes it a no-op. */
  runOnce(): Promise<void>;
  status(): Record<string, RepoSyncStatus>;
  /** Every listed repo has settled (indexed or failed) at least once. */
  allSettled(): boolean;
  /** The repo's tree is cloned under the clone dir. */
  readonly cloneDir: string;
  readonly readinessCheck: ReadinessCheck;
}

export interface IndexOutcome {
  /** False when another session holds the repo's advisory lock; nothing ran. */
  acquired: boolean;
}

export interface RepoSyncOptions {
  repos: SyncRepoConfig[];
  cloneDir: string;
  intervalMs: number;
  /** Index the checkout at `path` under the repo's lock. */
  index: (repo: SyncRepoConfig, path: string) => Promise<IndexOutcome>;
  /** The commit the index of `name` was built from (ci_repos.last_commit). */
  indexedCommit: (name: string) => Promise<string | null>;
  /** Resolves once the database answers; the first run waits for it. */
  waitForDb?: () => Promise<void>;
}

/** A failed git command; the message carries git's last stderr line, never the environment. */
export class GitError extends Error {}

/**
 * Environment for every git command: never prompt, never read a credential
 * helper, so an anonymous clone of a private repo fails at once.
 */
function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" };
}

/**
 * Pull the default branch of `url` into `dir` and return the checked-out commit.
 * A missing tree (or one with another origin) is cloned in full: detect_changes
 * needs history. An existing one fetches the default branch by name and detaches
 * at FETCH_HEAD: once HEAD is detached, a bare `git fetch origin` leaves
 * FETCH_HEAD on the alphabetically first remote branch.
 */
export async function checkoutDefaultBranch(
  url: string,
  dir: string,
  run: (args: string[], cwd: string) => Promise<string> = runGit,
): Promise<{ commit: string; branch: string; cloned: boolean }> {
  let cloned = false;
  if (existsSync(join(dir, ".git"))) {
    const origin = await run(["remote", "get-url", "origin"], dir).catch(() => null);
    if (origin !== url) {
      await rm(dir, { recursive: true, force: true });
      forgetGithubBase(dir);
    }
  }
  if (!existsSync(join(dir, ".git"))) {
    // Clone beside the target and rename, so a cut-off clone never looks like a tree.
    const partial = `${dir}.partial`;
    await rm(partial, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
    await mkdir(join(dir, ".."), { recursive: true });
    await run(["clone", "--quiet", "--no-recurse-submodules", url, partial], join(dir, ".."));
    await rename(partial, dir);
    forgetGithubBase(dir);
    cloned = true;
  }
  const ref = await run(["symbolic-ref", "refs/remotes/origin/HEAD"], dir);
  const branch = ref.replace(/^refs\/remotes\/origin\//, "");
  if (!cloned) {
    await run(["fetch", "--quiet", "origin", `refs/heads/${branch}`], dir);
    await run(["checkout", "--quiet", "--force", "--detach", "FETCH_HEAD"], dir);
  }
  const commit = await run(["rev-parse", "HEAD"], dir);
  return { commit, branch, cloned };
}

const running = new Set<Subprocess>();

/** Run git with no credential helper and no prompt; throws GitError with git's last stderr line. */
export async function runGit(args: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(["git", "-c", "credential.helper=", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: gitEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  running.add(proc);
  try {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      const last = err.trim().split("\n").filter(Boolean).pop() ?? `exit ${code}`;
      throw new GitError(`git ${args[0]} failed: ${last}`);
    }
    return out.trim();
  } finally {
    running.delete(proc);
  }
}

/**
 * Run `fn` holding `pg_try_advisory_lock(hashtext('yggdrasil:' || name))` on one
 * reserved connection, and unlock on that same connection. A lock taken through
 * the pool could be released by an idle timeout, or stay held when the unlock
 * runs on another connection.
 */
export async function withRepoLock<T>(
  sql: Sql,
  name: string,
  fn: () => Promise<T>,
): Promise<{ acquired: false } | { acquired: true; value: T }> {
  const conn = await sql.reserve();
  try {
    const key = `yggdrasil:${name}`;
    const [{ locked }] = await conn<{ locked: boolean }[]>`SELECT pg_try_advisory_lock(hashtext(${key}::text)) AS locked`;
    if (!locked) return { acquired: false };
    try {
      return { acquired: true, value: await fn() };
    } finally {
      // A failed unlock means the connection is gone, and the lock with it.
      await conn`SELECT pg_advisory_unlock(hashtext(${key}::text))`.catch((e) =>
        console.error(`[yggdrasil] sync: unlock of ${name} failed:`, e),
      );
    }
  } finally {
    conn.release();
  }
}

export function createRepoSync(opts: RepoSyncOptions): RepoSync {
  const states = new Map<string, RepoSyncStatus>(
    opts.repos.map((r) => [r.name, { state: "pending", settled: false, running: false }]),
  );
  const busy = new Set<string>();
  let passRunning = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      runOnce().catch((e) => console.error("[yggdrasil] sync: pass failed:", e));
    }, opts.intervalMs);
  }

  async function syncOne(repo: SyncRepoConfig) {
    if (busy.has(repo.name)) return;
    busy.add(repo.name);
    const s = states.get(repo.name)!;
    s.running = true;
    const t0 = performance.now();
    try {
      const dir = join(opts.cloneDir, repo.name);
      const { commit, branch, cloned } = await checkoutDefaultBranch(repo.url, dir);
      console.log(`[yggdrasil] sync: ${repo.name} ${cloned ? "cloned" : "fetched"} ${branch} at ${commit}`);
      if (stopped) return;
      const outcome = await opts.index(repo, dir);
      if (!outcome.acquired) throw new Error("another session holds the repo's index lock");
      const indexed = await opts.indexedCommit(repo.name);
      if (indexed !== commit) throw new Error(`index records commit ${indexed}, checkout is at ${commit}`);
      Object.assign(s, { state: "indexed", commit, reason: undefined });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.error(`[yggdrasil] sync: ${repo.name} failed: ${reason}`);
      Object.assign(s, { state: "failed", reason });
    } finally {
      s.running = false;
      s.settled = true;
      s.last_run_at = new Date().toISOString();
      s.last_duration_ms = Math.round(performance.now() - t0);
      busy.delete(repo.name);
    }
  }

  async function runOnce() {
    if (passRunning || stopped) return;
    passRunning = true;
    clearTimeout(timer);
    try {
      for (const repo of opts.repos) {
        if (stopped) break;
        await syncOne(repo);
      }
    } finally {
      passRunning = false;
      schedule();
    }
  }

  const sync: RepoSync = {
    cloneDir: opts.cloneDir,
    start() {
      (async () => {
        await opts.waitForDb?.();
        await runOnce();
      })().catch((e) => console.error("[yggdrasil] sync: first pass failed:", e));
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      for (const proc of running) proc.kill("SIGKILL");
    },
    runOnce,
    status() {
      return Object.fromEntries([...states].map(([name, s]) => [name, { ...s }]));
    },
    allSettled() {
      return [...states.values()].every((s) => s.settled);
    },
    readinessCheck: {
      reason: "listed repos not yet indexed",
      passed: async () => sync.allSettled(),
    },
  };
  return sync;
}
