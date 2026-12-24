import { describe, test, expect } from "bun:test";
import { inSnapshot, inTransaction, sql } from "../src/db/connection.ts";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";
import { childEnv } from "./helpers/child-env.ts";

/**
 * `sql` follows the transaction the calling code runs in (src/db/connection.ts).
 * Gated on YGGDRASIL_INTEGRATION_TESTS=1; writes only temporary tables.
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";

const pid = async () => (await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
const mode = async () =>
  (await sql`SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro`)[0];

describe.skipIf(!RUN)("sql inside a transaction", () => {
  test("30 snapshots at once on the pool of 10 each keep to one connection and one snapshot", async () => {
    const seen = await Promise.all(
      Array.from({ length: 30 }, () =>
        inSnapshot(async () => {
          const ids = await Promise.all([pid(), pid(), sql`SELECT pg_sleep(0.02)`.then(pid)]);
          await Bun.sleep(5);
          const snapshots = [];
          for (let i = 0; i < 3; i++) snapshots.push((await sql`SELECT pg_current_snapshot()::text AS s, pg_backend_pid() AS p`)[0]);
          return { ids: new Set([...ids, ...snapshots.map((s) => s.p)]).size, snapshots: new Set(snapshots.map((s) => s.s)).size };
        }),
      ),
    );
    expect(seen).toEqual(Array(30).fill({ ids: 1, snapshots: 1 }));
  }, 20_000);

  test("the context follows async generators, for await, timers and finally", async () => {
    await inTransaction(async () => {
      const own = await pid();
      async function* gen() {
        yield await pid();
        await Bun.sleep(1);
        yield await pid();
      }
      for await (const p of gen()) expect(p).toBe(own);
      for await (const _ of new Bun.Glob("*.json").scan({ cwd: import.meta.dir + "/.." })) expect(await pid()).toBe(own);
      expect(await new Promise((r) => setTimeout(() => r(pid()), 1))).toBe(own);
      try {
        throw new Error("x");
      } catch {
      } finally {
        expect(await pid()).toBe(own);
      }
    });
  });

  test("tagged queries, fragments, helpers, json, array and unsafe all run in it", async () => {
    await inTransaction(async () => {
      await sql`CREATE TEMP TABLE itest_tx (id int, name text, data jsonb) ON COMMIT DROP`;
      await sql`INSERT INTO itest_tx ${sql([{ id: 1, name: "a" }, { id: 2, name: "b" }], "id", "name")}`;
      await sql`UPDATE itest_tx SET data = ${sql.json({ k: 1 })} WHERE id = ANY(${sql.array([1, 2])}::int[])`;
      const filter = sql`AND name = ${"b"}`;
      expect((await sql`SELECT id, data FROM ${sql("itest_tx")} WHERE id IN ${sql([1, 2])} ${filter}`)[0]).toEqual({ id: 2, data: { k: 1 } });
      expect((await sql.unsafe("SELECT count(*)::int AS n FROM itest_tx WHERE id > $1", [1]))[0].n).toBe(1);
    });
  });

  test("the modes, and the helpers join an open transaction or snapshot", async () => {
    expect(await inTransaction(mode)).toEqual({ iso: "read committed", ro: "off" });
    expect(await inSnapshot(mode)).toEqual({ iso: "repeatable read", ro: "on" });
    await inTransaction(async () => {
      const own = await pid();
      expect(await inSnapshot(async () => [await pid(), await mode()])).toEqual([own, { iso: "read committed", ro: "off" }]);
      expect(await inTransaction(pid)).toBe(own);
    });
    await inSnapshot(async () => {
      const own = await pid();
      expect(await inTransaction(pid)).toBe(own);
    });
  });

  test("the pool's own `unsafe` is back as soon as a transaction has begun", async () => {
    const own = sql.unsafe;
    const begun = inTransaction(pid);
    expect(sql.unsafe).toBe(own);
    await begun;
    expect(sql.unsafe).toBe(own);
  });

  test("a failed query rolls everything back, even when its error was caught", async () => {
    await expect(
      inTransaction(async () => {
        await sql`SELECT 1/0`.catch(() => {});
      }),
    ).rejects.toThrow("division by zero");
  });

  test("begin throws everywhere, and what takes its own connection throws inside; end and options are the pool's", async () => {
    expect(() => sql.begin(async () => {})).toThrow(/inTransaction/);
    await inTransaction(async () => {
      expect(() => sql.begin(async () => {})).toThrow(/inTransaction/);
      expect(() => sql.reserve()).toThrow(/connection of its own/);
      expect(() => sql.listen("x", () => {})).toThrow(/connection of its own/);
      expect(() => sql.notify("x", "y")).toThrow(/connection of its own/);
      expect(sql.options.max).toBe(10);
    });
  });
});

describe.skipIf(!RUN)("a transaction whose connection is cut", () => {
  const cut = async () => cutPid(await pid());
  const cutPid = async (own: number) => {
    const { sql: other } = openPostgres(process.env.DATABASE_URL || DEFAULT_DATABASE_URL, { max: 1 });
    await other`SELECT pg_terminate_backend(${own})`;
    await other.end();
  };
  test.each([
    ["while the query it returns runs", async () => {
      const own = await pid();
      setTimeout(() => void cutPid(own), 20);
      return sql`SELECT pg_sleep(5)`;
    }],
    ["while a query runs", async () => void (await Promise.all([cut(), sql`SELECT pg_sleep(5)`]))],
    ["between queries, before another one", async () => {
      await cut();
      await Bun.sleep(50);
      await sql`SELECT 1`;
    }],
    ["before it resolves", async () => {
      await cut();
      await Bun.sleep(50);
    }],
    ["before it throws", async () => {
      await cut();
      await Bun.sleep(50);
      throw new Error("own failure");
    }],
  ] as const)("%s: it rejects, and the pool goes on", async (_when, fn) => {
    await expect(inTransaction(fn)).rejects.toThrow(/CONNECTION_CLOSED|terminating connection/);
    await Bun.sleep(50);
    // postgres.js 3.4.9 answers the first query on the reopened connection with the old
    // connection's FATAL error when that cut a running query; so does a plain pool query.
    await Promise.allSettled(Array.from({ length: 10 }, () => sql`SELECT 1`));
    expect(await Promise.all(Array.from({ length: 20 }, () => inSnapshot(async () => (await sql`SELECT 1 AS x`)[0].x)))).toEqual(Array(20).fill(1));
  });
});

describe.skipIf(!RUN)("a connection lost at an exact step of a transaction", () => {
  const ANY_END = ["resolves", "throws", "catches, resolves", "catches, queries again", "never settles"];
  const LOST = expect.stringMatching(/^rejects: .*CONNECTION_CLOSED/);
  const STATES: [when: string, ends: string[]][] = [
    ["BEGIN sent", ["resolves"]], // the function is never called
    ["BEGIN answered", ["resolves"]],
    ["between queries", ANY_END],
    ["before a query goes out", ANY_END],
    ["query queued", ANY_END],
    ["during a query", ANY_END],
    ["during a query, by a socket error", ANY_END],
    ["during a query, by the server", ANY_END],
    ["with the last answer", ANY_END],
    // "end" is the COMMIT, or the ROLLBACK of a function that throws.
    ["end queued", ["resolves", "throws"]],
    ["end sent", ["resolves", "throws"]],
    ["end answered", ["resolves", "throws"]],
    ["after it", ["resolves", "throws"]],
  ];
  const lose = async (when: string, end: string, poolMax: number) => {
    const child = Bun.spawn([process.execPath, `${import.meta.dir}/helpers/lost-connection.ts`, when, end], {
      env: childEnv({ DATABASE_URL: process.env.DATABASE_URL || DEFAULT_DATABASE_URL, YGGDRASIL_DB_POOL_MAX: String(poolMax) }),
      stdout: "pipe",
      stderr: "inherit",
    });
    return JSON.parse(await new Response(child.stdout).text());
  };

  test.each([1, 10].flatMap((poolMax) => STATES.map(([when, ends]) => [when, poolMax, ends] as const)))(
    "%s, pool of %i: the caller is told, nothing is thrown outside, the pool goes on and the lock is free",
    async (when, poolMax, ends) => {
      const seen: unknown[] = [];
      // Three at a time: each opens up to eleven connections, of the server's hundred.
      for (let i = 0; i < ends.length; i += 3) {
        seen.push(...(await Promise.all(ends.slice(i, i + 3).map(async (end) => [end, await lose(when, end, poolMax)]))));
      }
      expect(seen).toEqual(ends.map((end) => [end, {
        caller: when !== "after it" ? LOST : end === "throws" ? "rejects: own failure" : "resolves",
        called: !when.startsWith("BEGIN"),
        dropped: 1,
        uncaught: [],
        pool: when.endsWith("queued") ? "not checked" : "works",
        lock: "free",
      }]));
    },
    120_000, // for children that hang; a passing one takes under 1 s
  );
});

describe.skipIf(!RUN)("sql used after its transaction has ended", () => {
  test.each([
    ["resolved", inTransaction],
    ["resolved", inSnapshot],
  ] as const)("throws in late work of a transaction that %s", async (_how, helper) => {
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    let late!: Promise<unknown>;
    await helper(async () => {
      late = gate.then(() => sql`SELECT 1`);
    });
    go();
    await expect(late).rejects.toThrow("after its transaction ended");
  });

  test("throws in late work while the COMMIT runs", async () => {
    let late!: Promise<unknown>;
    await inTransaction(async () => {
      await sql.unsafe(`
        CREATE TEMP TABLE itest_slow_commit (id int) ON COMMIT DROP;
        CREATE FUNCTION pg_temp.slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.5); RETURN NULL; END $$;
        CREATE CONSTRAINT TRIGGER slow AFTER INSERT ON itest_slow_commit DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW EXECUTE FUNCTION pg_temp.slow();
        INSERT INTO itest_slow_commit VALUES (1)`);
      late = Bun.sleep(100).then(() => sql`SELECT 1`);
      late.catch(() => {});
    });
    await expect(late).rejects.toThrow("after its transaction ended");
  });

  test("blames the missing await, not a lost connection, also when the connection has closed since", async () => {
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    let late!: Promise<unknown>;
    const own = await inTransaction(async () => {
      late = gate.then(() => sql`SELECT 1`);
      return pid();
    });
    const { sql: other } = openPostgres(process.env.DATABASE_URL || DEFAULT_DATABASE_URL, { max: 1 });
    await other`SELECT pg_terminate_backend(${own}, 3000)`;
    await other.end();
    await Bun.sleep(50); // until the pool has seen the close
    go();
    await expect(late).rejects.toThrow("a query was not awaited");
    await Promise.allSettled(Array.from({ length: 10 }, () => sql`SELECT 1`)); // as after a cut: the old connection's error
  });

  test("throws in late work of one that was rolled back, and for the helpers and unsafe too", async () => {
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const late: Promise<unknown>[] = [];
    await inTransaction(async () => {
      late.push(gate.then(() => inTransaction(pid)), gate.then(() => sql.unsafe("SELECT 1")), gate.then(() => sql([1])));
      throw new Error("rolled back");
    }).catch(() => {});
    go();
    for (const l of await Promise.allSettled(late)) {
      expect(l.status).toBe("rejected");
      expect(String((l as PromiseRejectedResult).reason)).toContain("after its transaction ended");
    }
  });

  test("a query built inside and first awaited outside is not sent", async () => {
    const built: { q?: PromiseLike<unknown>; u?: PromiseLike<unknown> } = {};
    await inTransaction(async () => {
      built.q = sql`SELECT 1`;
      built.u = sql.unsafe("SELECT 1");
    });
    for (const q of [built.q!, built.u!]) {
      await expect((async () => await q)()).rejects.toThrow("after its transaction ended");
    }
  });
});
