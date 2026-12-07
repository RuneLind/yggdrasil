import { existsSync } from "node:fs";

/**
 * github.com source links for indexed repos. A repo gets links only when its
 * `origin` remote is a github.com https URL with no credentials; a laptop repo
 * with an ssh remote or none gets no link.
 */

export interface GithubBase {
  owner: string;
  repo: string;
  /** The indexed root's path inside the git work tree, `""` or ending in `/`. */
  prefix: string;
}

const REMOTE = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

/** `{owner, repo}` from a github.com https remote URL, else null. */
export function parseGithubRemote(url: string): { owner: string; repo: string } | null {
  const m = REMOTE.exec(url.trim());
  if (!m || /^\.+$/.test(m[1]) || /^\.+$/.test(m[2])) return null;
  return { owner: m[1], repo: m[2] };
}

/** `https://github.com/<owner>/<repo>/blob/<commit>/<path>#L<start>-L<end>`. */
export function githubBlobUrl(base: GithubBase, commit: string, path: string, start: number, end: number): string {
  const file = (base.prefix + path).split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${base.owner}/${base.repo}/blob/${commit}/${file}#L${start}-L${end}`;
}

async function git(cwd: string, ...args: string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 ? out.trim() : null;
  } catch {
    return null;
  }
}

// Keyed by repo path. A missing tree is not cached, so a repo whose clone
// fails at boot gets its links once a later sync clones it.
const baseCache = new Map<string, GithubBase | null>();

/** The link base for the repo at `repoPath`, or null when its remote is not github.com https. */
export async function githubBaseFor(repoPath: string): Promise<GithubBase | null> {
  if (baseCache.has(repoPath)) return baseCache.get(repoPath)!;
  if (!existsSync(repoPath)) return null;
  const remote = await git(repoPath, "remote", "get-url", "origin");
  const parsed = remote ? parseGithubRemote(remote) : null;
  const prefix = parsed ? await git(repoPath, "rev-parse", "--show-prefix") : null;
  const base = parsed && prefix !== null ? { ...parsed, prefix } : null;
  baseCache.set(repoPath, base);
  return base;
}

/** The working tree's HEAD commit, or null. */
export function headCommit(repoPath: string): Promise<string | null> {
  return git(repoPath, "rev-parse", "HEAD");
}

/** Drop the cached link base, for a tree that was removed and cloned again. */
export function forgetGithubBase(repoPath: string): void {
  baseCache.delete(repoPath);
}
