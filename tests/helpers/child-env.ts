/** Kept: a child without them downloads the embedding model during the tests. */
const PASSED_THROUGH = new Set(["YGGDRASIL_MODEL_CACHE", "YGGDRASIL_OFFLINE_MODELS"]);

/**
 * The environment for a server a test starts: this process's, without its database
 * URLs and its `YGGDRASIL_*` settings except the two for the embedding model, plus `extra`.
 */
export function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k === "DATABASE_URL" || k === "DB_URL") continue;
    if (k.startsWith("YGGDRASIL_") && !PASSED_THROUGH.has(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}
