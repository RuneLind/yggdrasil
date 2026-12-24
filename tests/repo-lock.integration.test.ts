import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "../src/db/connection.ts";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";
import { indexRepo } from "../src/indexer/index.ts";

/**
 * indexRepo holds the repo's advisory lock until its transaction ends; while another
 * session holds it, a run waits (`ifLocked: "wait"`, the default) or returns null
 * (`"skip"`). Gated on YGGDRASIL_INTEGRATION_TESTS=1.
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";

describe.skipIf(!RUN)("indexRepo's lock", () => {
  const name = `itest-lock-${crypto.randomUUID().slice(0, 8)}`;
  const key = `yggdrasil:${name}`;
  let other: ReturnType<typeof openPostgres>["sql"];
  let path: string;
  const run = (options: Parameters<typeof indexRepo>[1] = {}) =>
    indexRepo({ name, path, languages: ["java"], exclude: [] }, { skipEmbeddings: true, ...options });

  beforeAll(async () => {
    other = openPostgres(process.env.DATABASE_URL || DEFAULT_DATABASE_URL, { max: 1, onnotice: () => {} }).sql;
    path = await mkdtemp(join(tmpdir(), "ygg-lock-"));
    await writeFile(join(path, "A.java"), "class A {}\n");
  });
  afterAll(async () => {
    await sql`DELETE FROM ci_repos WHERE name = ${name}`;
    await other.end({ timeout: 5 });
    await rm(path, { recursive: true, force: true });
  });

  /** Whether a second session can take the lock now; releases it at once if so. */
  async function freeElsewhere(): Promise<boolean> {
    const [{ locked }] = await other<{ locked: boolean }[]>`SELECT pg_try_advisory_lock(hashtext(${key}::text)) AS locked`;
    if (locked) await other`SELECT pg_advisory_unlock(hashtext(${key}::text))`;
    return locked;
  }
  const rows = async () => (await other`SELECT 1 FROM ci_repos WHERE name = ${name}`).length;

  test("a lock held by another session: skip returns null and writes nothing, wait runs once it is free", async () => {
    await other`SELECT pg_advisory_lock(hashtext(${key}::text))`;
    let waiting: ReturnType<typeof run>;
    try {
      expect(await run({ ifLocked: "skip" })).toBeNull();
      let settled = false;
      waiting = run().finally(() => (settled = true));
      await Bun.sleep(300);
      expect(settled).toBe(false);
      expect(await rows()).toBe(0);
    } finally {
      await other`SELECT pg_advisory_unlock(hashtext(${key}::text))`;
    }
    expect(await waiting).toMatchObject({ changedFiles: 1 });
    expect(await rows()).toBe(1);
  });

  test("held during the run, free after it, and after one that throws", async () => {
    let free: boolean | undefined;
    await run({ afterExtract: async () => void (free = await freeElsewhere()) });
    expect(free).toBe(false);
    expect(await freeElsewhere()).toBe(true);

    await expect(run({ afterExtract: () => Promise.reject(new Error("index failed")) })).rejects.toThrow("index failed");
    expect(await freeElsewhere()).toBe(true);
  });
});
