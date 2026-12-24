import { existsSync, renameSync } from "node:fs";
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
  /** Clear the timer, start no new run, terminate running git commands. */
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
  /** Runs git; default `runGit`. */
  run?: GitRunner;
  /** Kill bounds per git command; default `GIT_TIMEOUTS`. */
  gitTimeouts?: { cloneMs: number; otherMs: number };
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

/** Runs one git command in `cwd`; aborting `signal` kills it. */
export type GitRunner = (args: string[], cwd: string, signal?: AbortSignal) => Promise<string>;

/**
 * Kill bounds for one git command. A full clone of melosys-web (41 MB) took 7 s on
 * a home line (2026-12-07), so 10 min leaves ~85x headroom; every other command
 * moves at most a fetch's worth of objects.
 */
export const GIT_TIMEOUTS = { cloneMs: 600_000, otherMs: 180_000 };

/** `run` with each command killed and rejected once its bound (clone or other) runs out. */
export function boundedGit(run: GitRunner, bounds: { cloneMs: number; otherMs: number }): GitRunner {
  return (args, cwd) => {
    const ms = args[0] === "clone" ? bounds.cloneMs : bounds.otherMs;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new GitError(`git ${args[0]} timed out after ${ms / 1000} s`));
      }, ms);
    });
    return Promise.race([run(args, cwd, abort.signal), timedOut]).finally(() => clearTimeout(timer));
  };
}

/** Where `cloneInto` puts the old tree while it swaps the new one in. */
const asideOf = (dir: string) => `${dir}.old`;

/**
 * A swap cut off between its two renames left `<dir>.old` and no `<dir>`: put it
 * back. Any other leftover `<dir>.old` is deleted.
 */
async function recoverAside(dir: string): Promise<void> {
  const aside = asideOf(dir);
  if (!existsSync(aside)) return;
  if (!existsSync(dir)) await rename(aside, dir);
  else await rm(aside, { recursive: true, force: true });
}

/**
 * Clone `url` beside `dir` and swap it in, so a cut-off clone never replaces a
 * tree. Both renames run synchronously, back to back: no tool call sees the
 * directory missing between them. The old tree is deleted after the swap.
 */
async function cloneInto(url: string, dir: string, run: GitRunner): Promise<void> {
  const partial = `${dir}.partial`;
  const aside = asideOf(dir);
  await rm(partial, { recursive: true, force: true });
  await rm(aside, { recursive: true, force: true });
  await mkdir(join(dir, ".."), { recursive: true });
  await run(["clone", "--quiet", "--no-recurse-submodules", url, partial], join(dir, ".."));
  const hadTree = existsSync(dir);
  if (hadTree) renameSync(dir, aside);
  try {
    renameSync(partial, dir);
  } catch (e) {
    if (hadTree) renameSync(aside, dir);
    throw e;
  }
  forgetGithubBase(dir);
  await rm(aside, { recursive: true, force: true });
}

/** The branch origin's HEAD names right now (`ls-remote --symref`), so a changed default is followed. */
async function remoteDefaultBranch(dir: string, run: GitRunner): Promise<string> {
  const out = await run(["ls-remote", "--symref", "origin", "HEAD"], dir);
  const m = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(out);
  if (!m) throw new GitError("git ls-remote: origin's HEAD names no branch");
  return m[1];
}

/**
 * Pull the default branch of `url` into `dir` and return the checked-out commit.
 * A missing tree (or one with another origin) is cloned in full: detect_changes
 * needs history. An existing one asks origin for its default branch, fetches it
 * by name and detaches at FETCH_HEAD: once HEAD is detached, a bare
 * `git fetch origin` leaves FETCH_HEAD on the alphabetically first remote branch.
 * If updating an existing tree fails (a lock file left by a killed git, a broken
 * tree), it is cloned afresh once in the same call; the old tree stays until the
 * new clone is complete. Once `signal` is aborted (the sync stopped), a failed
 * update is rethrown, never followed by a clone.
 */
export async function checkoutDefaultBranch(
  url: string,
  dir: string,
  run: GitRunner = runGit,
  signal?: AbortSignal,
): Promise<{ commit: string; branch: string; cloned: boolean }> {
  await recoverAside(dir);
  if (existsSync(join(dir, ".git"))) {
    const origin = await run(["remote", "get-url", "origin"], dir).catch(() => null);
    if (origin === url) {
      try {
        const branch = await remoteDefaultBranch(dir, run);
        await run(["fetch", "--quiet", "origin", `refs/heads/${branch}`], dir);
        await run(["checkout", "--quiet", "--force", "--detach", "FETCH_HEAD"], dir);
        return { commit: await run(["rev-parse", "HEAD"], dir), branch, cloned: false };
      } catch (e) {
        if (signal?.aborted) throw e;
        console.error(`[yggdrasil] sync: updating ${dir} failed (${(e as Error).message}); cloning afresh`);
      }
    }
  }
  await cloneInto(url, dir, run);
  const ref = await run(["symbolic-ref", "refs/remotes/origin/HEAD"], dir);
  const branch = ref.replace(/^refs\/remotes\/origin\//, "");
  return { commit: await run(["rev-parse", "HEAD"], dir), branch, cloned: true };
}

interface RunningGit {
  proc: Subprocess;
  /** Pending SIGKILL, set by terminate(). */
  killTimer?: ReturnType<typeof setTimeout>;
}
const running = new Set<RunningGit>();

/** Run git with no credential helper and no prompt; throws GitError with git's last stderr line. */
export async function runGit(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  // Abort a transfer that stays under 1 KB/s for 60 s (a dead connection).
  const config = ["-c", "credential.helper=", "-c", "core.hooksPath=/dev/null", "-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60"];
  const proc = Bun.spawn(["git", ...config, ...args], {
    cwd,
    env: gitEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true, // leads its own process group, which terminate() signals
  });
  const entry: RunningGit = { proc };
  running.add(entry);
  const onAbort = () => terminate(entry);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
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
    // Settled: no signal may follow, because the group's id can be reused from here on.
    signal?.removeEventListener("abort", onAbort);
    clearTimeout(entry.killTimer);
    running.delete(entry);
  }
}

/**
 * Signals git's process group: git on Linux dies of a SIGTERM without passing it on to
 * its transport helper (`git-remote-http`), which would live on and hold git's pipes.
 * SIGTERM lets git remove its lock files. SIGKILL follows after 5 s unless runGit has
 * settled by then: git's own exit is not enough, since a child it left can still hold
 * the pipes. A server that exits first sends no SIGKILL.
 */
function terminate(git: RunningGit) {
  signalGroup(git.proc, "SIGTERM");
  git.killTimer ??= setTimeout(() => signalGroup(git.proc, "SIGKILL"), 5_000);
}

function signalGroup(proc: Subprocess, signal: "SIGTERM" | "SIGKILL") {
  try {
    process.kill(-proc.pid, signal);
  } catch (e) {
    // Nothing left to signal: ESRCH, or on macOS EPERM while the group's last process awaits reaping.
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw e;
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

/**
 * Resolve once `query` succeeds; a failed query is retried after `pauseMs`, for
 * as long as it takes. Each `attemptMs` without an answer is logged. A query
 * with no answer after `staleAttempts` attempts (a half-open pooled connection)
 * is left pending and a fresh one starts beside it; an answer from any of them
 * ends the wait. When `maxPending` queries are stuck that way, the wait ends
 * anyway: the sync pass then runs and settles each repo with its own failure.
 */
export async function waitForDatabase(
  query: () => Promise<unknown>,
  opts: { attemptMs: number; pauseMs: number; staleAttempts?: number; maxPending?: number; log?: (msg: string) => void },
): Promise<void> {
  const log = opts.log ?? ((msg) => console.error(`[yggdrasil] sync: waiting for the database: ${msg}`));
  const staleAttempts = opts.staleAttempts ?? 5;
  const maxPending = opts.maxPending ?? 3;
  type Settled = { call: Promise<Settled>; error: Error | null };
  const pending = new Set<Promise<Settled>>();
  const start = () => {
    const call: Promise<Settled> = Promise.resolve()
      .then(query)
      .then(
        () => ({ call, error: null }),
        (e: unknown) => ({ call, error: e instanceof Error ? e : new Error(String(e)) }),
      );
    pending.add(call);
  };
  start();
  let unanswered = 0;
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      ...pending,
      new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), opts.attemptMs))),
    ]);
    clearTimeout(timer);
    if (outcome === "timeout") {
      log(`no answer within ${opts.attemptMs} ms`);
      if (++unanswered < staleAttempts) continue;
      unanswered = 0;
      if (pending.size >= maxPending) {
        log(`${pending.size} queries stuck without an answer; running the sync pass anyway`);
        return;
      }
      start();
      continue;
    }
    if (outcome.error === null) return;
    pending.delete(outcome.call);
    log(outcome.error.message);
    unanswered = 0;
    await Bun.sleep(opts.pauseMs);
    if (pending.size === 0) start();
  }
}

export function createRepoSync(opts: RepoSyncOptions): RepoSync {
  const states = new Map<string, RepoSyncStatus>(
    opts.repos.map((r) => [r.name, { state: "pending", settled: false, running: false }]),
  );
  const busy = new Set<string>();
  const bounded = boundedGit(opts.run ?? runGit, opts.gitTimeouts ?? GIT_TIMEOUTS);
  const stopping = new AbortController();
  // After stop() no git command starts: one started then would not be in the set
  // stop() terminated, and the process exit would orphan it.
  const git: GitRunner = (args, cwd) =>
    stopping.signal.aborted ? Promise.reject(new GitError(`git ${args[0]} not started: the sync stopped`)) : bounded(args, cwd);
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
      const { commit, branch, cloned } = await checkoutDefaultBranch(repo.url, dir, git, stopping.signal);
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
      stopping.abort();
      clearTimeout(timer);
      for (const entry of running) terminate(entry);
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
