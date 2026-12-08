import { sql } from "./connection.ts";

export interface CiFile {
  id: string;
  repo_id: string;
  path: string;
  language: string;
  content_hash: string;
  indexed_at: Date;
}

/**
 * Resolve the file row for (repo, path), creating a placeholder for new files, and
 * report whether its content changed — WITHOUT persisting the new content_hash.
 *
 * The hash is the durable "this file is fully indexed" marker, so it must land only
 * after the file's symbols/imports/edges are stored (see markFileIndexed). New files
 * are inserted with an empty hash so that a crash before markFileIndexed leaves the
 * row looking un-indexed (hash mismatch) and it gets re-processed, rather than being
 * skipped forever as symbol-less.
 */
export async function ensureFile(
  repoId: string,
  path: string,
  language: string,
  contentHash: string,
): Promise<{ id: string; changed: boolean }> {
  const [existing] = await sql<{ id: string; content_hash: string }[]>`
    SELECT id, content_hash FROM ci_files
    WHERE repo_id = ${repoId} AND path = ${path}
  `;

  if (existing) {
    return { id: existing.id, changed: existing.content_hash !== contentHash };
  }

  const [row] = await sql<{ id: string }[]>`
    INSERT INTO ci_files (repo_id, path, language, content_hash)
    VALUES (${repoId}, ${path}, ${language}, '')
    RETURNING id
  `;

  return { id: row.id, changed: true };
}

/** Persist the content_hash (+ language) once a file's symbols/imports/edges are
 *  durably stored. Until this runs, the file reads as un-indexed and re-processes. */
export async function markFileIndexed(
  fileId: string,
  language: string,
  contentHash: string,
): Promise<void> {
  await sql`
    UPDATE ci_files
    SET content_hash = ${contentHash}, language = ${language}, indexed_at = now()
    WHERE id = ${fileId}
  `;
}

/**
 * Store the package of every changed file in one statement per 1,000 files; Phase 2
 * resolves same-package type names and functions against it.
 */
export async function setFilePackages(rows: { fileId: string; packageName: string | null }[], chunkSize = 1000): Promise<void> {
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    await sql`
      UPDATE ci_files f SET package_name = v.package_name
      FROM (SELECT unnest(${sql.array(chunk.map((r) => r.fileId))}::uuid[]) AS id,
                   unnest(${sql.array(chunk.map((r) => r.packageName))}::text[]) AS package_name) v
      WHERE f.id = v.id
    `;
  }
}

/**
 * Links pair a symbol's lines with `ci_files.link_commit`, so a changed file's commit
 * is cleared before its old symbols go and set only once the new ones are stored:
 * a reader then sees old lines with the old commit, no commit, or new with new.
 * The hash is emptied too: until markFileIndexed stamps the new one, the stored
 * symbols are not the stored hash's content, and a run that fails in between must
 * not leave the file looking unchanged to a tree back at that old content.
 */
export async function clearFileLink(fileId: string): Promise<void> {
  await sql`UPDATE ci_files SET link_commit = NULL, content_hash = '' WHERE id = ${fileId}`;
}

export async function setFileLink(fileId: string, commit: string): Promise<void> {
  await sql`UPDATE ci_files SET link_commit = ${commit} WHERE id = ${fileId}`;
}

/** Move unchanged files' link to `commit`: their content, and so their lines, are the same there. */
export async function setUnchangedFileLinks(fileIds: string[], commit: string, chunkSize = 5000): Promise<void> {
  for (let i = 0; i < fileIds.length; i += chunkSize) {
    await sql`
      UPDATE ci_files SET link_commit = ${commit}
      WHERE id = ANY(${sql.array(fileIds.slice(i, i + chunkSize))}::uuid[]) AND link_commit IS DISTINCT FROM ${commit}
    `;
  }
}

export async function deleteFileData(fileId: string): Promise<void> {
  // ci_symbols cascade-deletes ci_edges (and ci_ts_bindings rows targeting them) via FK;
  // the file's own import/export rows need explicit deletes.
  await Promise.all([
    sql`DELETE FROM ci_symbols WHERE file_id = ${fileId}`,
    sql`DELETE FROM ci_import_map WHERE file_id = ${fileId}`,
    sql`DELETE FROM ci_ts_imports WHERE file_id = ${fileId}`,
    sql`DELETE FROM ci_ts_exports WHERE file_id = ${fileId}`,
    sql`DELETE FROM ci_ts_bindings WHERE file_id = ${fileId}`,
    sql`DELETE FROM ci_ts_static_props WHERE file_id = ${fileId}`,
  ]);
}

export async function getFilesByRepo(repoId: string): Promise<CiFile[]> {
  return sql<CiFile[]>`
    SELECT * FROM ci_files WHERE repo_id = ${repoId} ORDER BY path
  `;
}

export async function deleteStaleFiles(
  repoId: string,
  currentPaths: string[],
): Promise<number> {
  if (currentPaths.length === 0) return 0;
  const result = await sql`
    DELETE FROM ci_files
    WHERE repo_id = ${repoId} AND path != ALL(${currentPaths})
  `;
  return result.count;
}
