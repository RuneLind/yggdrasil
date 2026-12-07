import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { sql } from "../src/db/connection.ts";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";
import { withRepoLock } from "../src/sync/repo-sync.ts";

/**
 * withRepoLock takes and releases the repo's advisory lock on one reserved
 * connection, while other pool traffic runs. Session-level advisory locks only:
 * nothing is written. Gated on YGGDRASIL_INTEGRATION_TESTS=1.
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";

describe.skipIf(!RUN)("withRepoLock", () => {
  const name = `itest-lock-${crypto.randomUUID().slice(0, 8)}`;
  const key = `yggdrasil:${name}`;
  let other: ReturnType<typeof openPostgres>["sql"];

  beforeAll(() => {
    other = openPostgres(process.env.DATABASE_URL || DEFAULT_DATABASE_URL, { max: 1, onnotice: () => {} }).sql;
  });
  afterAll(async () => {
    await other.end({ timeout: 5 });
  });

  /** Whether a second session can take the lock now; releases it at once if so. */
  async function freeElsewhere(): Promise<boolean> {
    const [{ locked }] = await other<{ locked: boolean }[]>`SELECT pg_try_advisory_lock(hashtext(${key}::text)) AS locked`;
    if (locked) await other`SELECT pg_advisory_unlock(hashtext(${key}::text))`;
    return locked;
  }

  const poolTraffic = () => Promise.all(Array.from({ length: 30 }, () => sql`SELECT pg_sleep(0.01)`));

  test("holds the lock during the run and releases it on the same connection under pool traffic", async () => {
    const result = await withRepoLock(sql, name, async () => {
      const traffic = poolTraffic();
      expect(await freeElsewhere()).toBe(false);
      await traffic;
      return 42;
    });
    expect(result).toEqual({ acquired: true, value: 42 });
    await poolTraffic();
    expect(await freeElsewhere()).toBe(true);
  });

  test("a throwing run still releases the lock", async () => {
    await expect(withRepoLock(sql, name, async () => {
      await poolTraffic();
      throw new Error("index failed");
    })).rejects.toThrow("index failed");
    expect(await freeElsewhere()).toBe(true);
  });

  test("a lock held by another session: not acquired, nothing runs", async () => {
    await other`SELECT pg_advisory_lock(hashtext(${key}::text))`;
    try {
      let ran = false;
      const result = await withRepoLock(sql, name, async () => {
        ran = true;
      });
      expect(result).toEqual({ acquired: false });
      expect(ran).toBe(false);
    } finally {
      await other`SELECT pg_advisory_unlock(hashtext(${key}::text))`;
    }
  });
});
