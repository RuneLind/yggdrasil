import { join } from "path";
import type { SupportedLanguage } from "./indexer/parser.ts";

export interface RepoConfig {
  name: string;
  path: string;
  languages?: SupportedLanguage[];
  exclude?: string[];
}

const CONFIG_FILE = "repos.json";

/** Load repo configuration from repos.json or CLI args. */
export async function loadRepoConfigs(
  configPath?: string,
): Promise<RepoConfig[]> {
  const path = configPath ?? join(process.cwd(), CONFIG_FILE);
  const file = Bun.file(path);

  if (!(await file.exists())) {
    return [];
  }

  const raw = await file.json();
  if (!Array.isArray(raw)) {
    throw new Error(`${path}: expected a JSON array of repo configs`);
  }

  return raw.map((entry: any) => ({
    name: entry.name,
    path: entry.path,
    languages: entry.languages,
    exclude: entry.exclude,
  }));
}

/** Create a RepoConfig from CLI arguments. */
export function repoConfigFromArgs(
  repoPath: string,
  name?: string,
): RepoConfig {
  const resolvedPath = repoPath.startsWith("/")
    ? repoPath
    : join(process.cwd(), repoPath);

  return {
    name: name ?? resolvedPath.split("/").pop() ?? "unknown",
    path: resolvedPath,
  };
}

/** One repo the server clones and indexes itself (`YGGDRASIL_REPOS`). */
export interface SyncRepoConfig {
  name: string;
  /** `https://github.com/<owner>/<repo>.git`: public, anonymous, no credentials. */
  url: string;
  languages?: SupportedLanguage[];
  exclude?: string[];
}

const SUPPORTED_LANGUAGES: readonly SupportedLanguage[] = ["java", "kotlin", "typescript", "tsx"];
// The name becomes a directory under the clone dir: no separators, and not `.` or `..`.
const REPO_NAME = /^[A-Za-z0-9._-]+$/;
const GITHUB_HTTPS_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\.git$/;

function isGithubHttpsUrl(url: unknown): url is string {
  const m = typeof url === "string" ? GITHUB_HTTPS_URL.exec(url) : null;
  return m !== null && !/^\.+$/.test(m[1]) && !/^\.+$/.test(m[2]);
}

/**
 * Parse `YGGDRASIL_REPOS`, a JSON list of `{name, url, languages?, exclude?}`.
 * An entry that fails validation is refused with a reason and the rest are kept;
 * a value that is not a JSON array refuses everything.
 */
export function parseSyncRepos(raw: string | undefined): { repos: SyncRepoConfig[]; errors: string[] } {
  if (raw === undefined || raw.trim() === "") return { repos: [], errors: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { repos: [], errors: [`YGGDRASIL_REPOS is not valid JSON: ${(e as Error).message}`] };
  }
  if (!Array.isArray(parsed)) return { repos: [], errors: ["YGGDRASIL_REPOS must be a JSON array"] };

  const repos: SyncRepoConfig[] = [];
  const errors: string[] = [];
  parsed.forEach((entry: any, i) => {
    const refuse = (why: string) => errors.push(`YGGDRASIL_REPOS[${i}] refused: ${why}`);
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return refuse("not an object");
    const { name, url, languages, exclude } = entry;
    if (typeof name !== "string" || !REPO_NAME.test(name) || /^\.+$/.test(name)) {
      return refuse(`name must match ${REPO_NAME} and not be only dots`);
    }
    if (repos.some((r) => r.name === name)) return refuse(`duplicate name ${name}`);
    if (!isGithubHttpsUrl(url)) {
      return refuse(`${name}: url must be https://github.com/<owner>/<repo>.git, with no credentials`);
    }
    if (languages !== undefined && (!Array.isArray(languages) || languages.length === 0 ||
        !languages.every((l) => SUPPORTED_LANGUAGES.includes(l)))) {
      return refuse(`${name}: languages must be a non-empty list of ${SUPPORTED_LANGUAGES.join(", ")}`);
    }
    if (exclude !== undefined && (!Array.isArray(exclude) || !exclude.every((g) => typeof g === "string"))) {
      return refuse(`${name}: exclude must be a list of glob strings`);
    }
    repos.push({ name, url, ...(languages ? { languages } : {}), ...(exclude ? { exclude } : {}) });
  });
  return { repos, errors };
}
