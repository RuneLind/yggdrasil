import { sql } from "./connection.ts";

export interface CiRepo {
  id: string;
  name: string;
  path: string;
  last_commit: string | null;
  /** `owner/repo` on github.com, recorded at index time; null when the origin is not github.com https. */
  github_repo: string | null;
  /** The indexed root's path inside the work tree, `""` or ending in `/`. */
  github_prefix: string | null;
  extractor_version: number | null;
  indexed_at: Date | null;
  created_at: Date;
}

/**
 * CiRepo's columns. A query that runs in a transaction names its columns: after a migration
 * adds one, PostgreSQL refuses a prepared `*`, and the retry fails there.
 */
const REPO_COLUMNS = Object.keys({
  id: true, name: true, path: true, last_commit: true, indexed_at: true, created_at: true,
  extractor_version: true, github_repo: true, github_prefix: true,
} satisfies Record<keyof CiRepo, true>);

export interface CiRepoWithStats extends CiRepo {
  total_symbols: number;
  embedded_symbols: number;
}

export async function upsertRepo(
  name: string,
  path: string,
): Promise<CiRepo> {
  const [row] = await sql<CiRepo[]>`
    INSERT INTO ci_repos (name, path)
    VALUES (${name}, ${path})
    ON CONFLICT (name) DO UPDATE SET path = ${path}
    RETURNING ${sql(REPO_COLUMNS)}
  `;
  return row;
}

export async function getRepo(name: string): Promise<CiRepo | undefined> {
  const [row] = await sql<CiRepo[]>`
    SELECT ${sql(REPO_COLUMNS)} FROM ci_repos WHERE name = ${name}
  `;
  return row;
}

export async function listRepos(): Promise<CiRepo[]> {
  return sql<CiRepo[]>`SELECT * FROM ci_repos ORDER BY name`;
}

/**
 * List repos with symbol/embedding counts. Use this for `list_repos` so a
 * degraded index (e.g. embedded_symbols == 0) is visible at a glance.
 */
export async function listReposWithStats(): Promise<CiRepoWithStats[]> {
  return sql<CiRepoWithStats[]>`
    SELECT
      r.*,
      coalesce(stats.total_symbols, 0)::int    AS total_symbols,
      coalesce(stats.embedded_symbols, 0)::int AS embedded_symbols
    FROM ci_repos r
    LEFT JOIN (
      SELECT
        f.repo_id,
        count(*)             AS total_symbols,
        count(s.embedding)   AS embedded_symbols
      FROM ci_symbols s
      JOIN ci_files f ON f.id = s.file_id
      GROUP BY f.repo_id
    ) stats ON stats.repo_id = r.id
    ORDER BY r.name
  `;
}

/** `clock_timestamp()`: `now()` is the transaction's start, before any wait for the repo's lock. */
export async function updateRepoCommit(
  repoId: string,
  commit: string,
): Promise<void> {
  await sql`
    UPDATE ci_repos
    SET last_commit = ${commit}, indexed_at = clock_timestamp()
    WHERE id = ${repoId}
  `;
}

export async function updateRepoExtractorVersion(repoId: string, version: number): Promise<void> {
  await sql`UPDATE ci_repos SET extractor_version = ${version} WHERE id = ${repoId}`;
}

export async function updateRepoGithub(repoId: string, base: { owner: string; repo: string; prefix: string } | null): Promise<void> {
  await sql`
    UPDATE ci_repos
    SET github_repo = ${base ? `${base.owner}/${base.repo}` : null}, github_prefix = ${base?.prefix ?? null}
    WHERE id = ${repoId}
  `;
}
