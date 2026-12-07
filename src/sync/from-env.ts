import { parseSyncRepos } from "../config.ts";
import { sql } from "../db/connection.ts";
import { getRepo } from "../db/repos.ts";
import { indexRepo } from "../indexer/index.ts";
import { createRepoSync, withRepoLock, type RepoSync } from "./repo-sync.ts";

export const DEFAULT_CLONE_DIR = "/tmp/repos";
export const DEFAULT_SYNC_INTERVAL_SECONDS = 600;

/**
 * The repo sync `YGGDRASIL_REPOS` asks for, or null when it is unset. Refused
 * entries are logged and left out; `configErrors` keeps them for /health.
 * `YGGDRASIL_CLONE_DIR` (default /tmp/repos) and `YGGDRASIL_SYNC_INTERVAL_SECONDS`
 * (default 600) tune it.
 */
export function repoSyncFromEnv(
  env: Record<string, string | undefined> = process.env,
): { sync: RepoSync; configErrors: string[] } | null {
  const raw = env.YGGDRASIL_REPOS;
  if (raw === undefined || raw.trim() === "") return null;
  const { repos, errors } = parseSyncRepos(raw);
  for (const e of errors) console.error(`[yggdrasil] sync: ${e}`);
  const seconds = Number(env.YGGDRASIL_SYNC_INTERVAL_SECONDS ?? DEFAULT_SYNC_INTERVAL_SECONDS);
  const intervalMs = (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_SYNC_INTERVAL_SECONDS) * 1000;

  const sync = createRepoSync({
    repos,
    cloneDir: env.YGGDRASIL_CLONE_DIR || DEFAULT_CLONE_DIR,
    intervalMs,
    index: async (repo, path) => {
      const r = await withRepoLock(sql, repo.name, () =>
        indexRepo({ name: repo.name, path, languages: repo.languages, exclude: repo.exclude }),
      );
      return { acquired: r.acquired };
    },
    indexedCommit: async (name) => (await getRepo(name))?.last_commit ?? null,
    waitForDb: async () => {
      for (;;) {
        try {
          await sql`SELECT 1`;
          return;
        } catch (e) {
          console.error("[yggdrasil] sync: waiting for the database:", (e as Error).message);
          await Bun.sleep(2_000);
        }
      }
    },
  });
  console.log(
    `[yggdrasil] sync: ${repos.length} repo(s) into ${sync.cloneDir}, every ${intervalMs / 1000} s: ${repos.map((r) => r.name).join(", ")}`,
  );
  return { sync, configErrors: errors };
}
