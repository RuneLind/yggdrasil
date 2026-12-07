-- github.com links pair a symbol's lines with the commit they were read from.

-- The commit whose content the file's symbols were extracted from; NULL while the
-- file is being re-extracted, when the tree was dirty, or until the next index
-- run stamps it (no backfill: a link from ci_repos.last_commit may already be wrong).
ALTER TABLE ci_files ADD COLUMN link_commit TEXT;

-- The github.com repo (`owner/repo`) and the indexed root's path inside the work
-- tree, recorded at index time, so links survive a missing source tree.
ALTER TABLE ci_repos
  ADD COLUMN github_repo TEXT,
  ADD COLUMN github_prefix TEXT;
