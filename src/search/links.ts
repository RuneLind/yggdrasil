import { sql } from "../db/connection.ts";
import { githubBlobUrl } from "../github-links.ts";

/** A symbol-like result row that can carry a github.com link. */
export interface Linkable {
  repo_name: string;
  file_path: string;
  start_line?: number;
  end_line?: number;
  /** The symbol's id: `id` on a symbol row, `symbol_id` on an edge neighbour. */
  id?: string;
  symbol_id?: string;
}

/**
 * Add `commit` and `github_url` to each item whose file has a link commit
 * (ci_files.link_commit, the commit its symbols were extracted from) in a repo
 * indexed from a github.com https remote. One query reads the symbol, its file's
 * commit and the repo's github.com name together: a symbol an index run has replaced
 * since `items` was read (`search` reads outside a snapshot) is gone, so a link never
 * pairs lines with another commit's content. Other items come back unchanged.
 */
export async function attachLinks<T extends Linkable>(items: T[]): Promise<(T & { commit?: string; github_url?: string })[]> {
  const ids = [...new Set(items.map((i) => i.symbol_id ?? i.id).filter((id): id is string => !!id))];
  if (ids.length === 0) return items;
  const rows = await sql<
    { id: string; start_line: number; end_line: number; link_commit: string | null; github_repo: string | null; github_prefix: string | null }[]
  >`
    SELECT s.id, s.start_line, s.end_line, f.link_commit, r.github_repo, r.github_prefix
    FROM ci_symbols s
    JOIN ci_files f ON f.id = s.file_id
    JOIN ci_repos r ON r.id = f.repo_id
    WHERE s.id IN ${sql(ids)}
  `;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return items.map((item) => {
    const row = byId.get(item.symbol_id ?? item.id ?? "");
    if (!row?.link_commit || !row.github_repo || row.github_prefix === null) return item;
    if (item.start_line !== row.start_line || item.end_line !== row.end_line) return item;
    const [owner, repo] = row.github_repo.split("/");
    const base = { owner, repo, prefix: row.github_prefix };
    return {
      ...item,
      commit: row.link_commit,
      github_url: githubBlobUrl(base, row.link_commit, item.file_path, row.start_line, row.end_line),
    };
  });
}
