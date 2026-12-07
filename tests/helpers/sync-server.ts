// Test entry: the server with a repo sync over a local fixture remote. YGGDRASIL_REPOS
// accepts only github.com https URLs, so the test builds the sync itself.
// Env: DATABASE_URL (migrated), YGGDRASIL_PORT, FIXTURE_REMOTE, FIXTURE_CLONE_DIR, FIXTURE_INTERVAL_MS.
import { sql } from "../../src/db/connection.ts";
import { getRepo } from "../../src/db/repos.ts";
import { indexRepo } from "../../src/indexer/index.ts";
import { createRepoSync, withRepoLock } from "../../src/sync/repo-sync.ts";
import { startServer } from "../../src/mcp/server.ts";

const sync = createRepoSync({
  repos: [{ name: "fixture", url: process.env.FIXTURE_REMOTE!, languages: ["java"], exclude: [] }],
  cloneDir: process.env.FIXTURE_CLONE_DIR!,
  intervalMs: Number(process.env.FIXTURE_INTERVAL_MS),
  index: async (repo, path) => {
    const r = await withRepoLock(sql, repo.name, () =>
      indexRepo({ name: repo.name, path, languages: repo.languages, exclude: repo.exclude }, { skipEmbeddings: true }),
    );
    return { acquired: r.acquired };
  },
  indexedCommit: async (name) => (await getRepo(name))?.last_commit ?? null,
});
startServer({ repoSync: { sync, configErrors: [] } });
