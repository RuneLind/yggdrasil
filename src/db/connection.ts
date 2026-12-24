import { AsyncLocalStorage } from "node:async_hooks";
import type postgres from "postgres";
import { DEFAULT_DATABASE_URL, openPostgres, resolveCliDatabaseUrl } from "./postgres-connection.ts";

// Built when the module loads, from `DATABASE_URL || DB_URL || default` as the
// environment stands then, so a CLI run in the pod (`bun run embed`) lands on
// nais's DB_URL without going through the entrypoint.
const url = resolveCliDatabaseUrl() ?? DEFAULT_DATABASE_URL;

const DEFAULT_POOL_MAX = 10;
const poolMax = Number(process.env.YGGDRASIL_DB_POOL_MAX || DEFAULT_POOL_MAX);

const opened = openPostgres(url, {
  max: Number.isInteger(poolMax) && poolMax > 0 ? poolMax : DEFAULT_POOL_MAX,
  idle_timeout: 20,
  connect_timeout: 10,
});
const pool = opened.sql;

interface OpenTransaction {
  tx: postgres.TransactionSql;
  /** Set once the transaction's function has settled or its connection is lost. */
  ended: boolean;
}

/** The transaction the running code was started in, if any. */
const current = new AsyncLocalStorage<OpenTransaction>();

function endedError(): Error {
  return new Error("sql used after its transaction ended: a query was not awaited inside inTransaction/inSnapshot");
}

/**
 * postgres.js sends a query when it is first awaited, not when it is built, so one
 * built inside the transaction and awaited after it would run on a connection that may
 * by then serve another caller's transaction. Checks again at the moment of sending.
 */
function guarded<T>(open: OpenTransaction, value: T): T {
  if (value instanceof Promise && "handler" in value) {
    const query = value as unknown as { handler: (q: { reject: (e: Error) => void }) => void };
    const send = query.handler;
    query.handler = (q) => (open.ended ? q.reject(endedError()) : send(q));
  }
  return value;
}

/** Each of these takes a pool connection of its own, also when called on a transaction's handle. */
const OWN_CONNECTION: ReadonlySet<PropertyKey> = new Set(["reserve", "listen", "notify", "subscribe"]);
/** These act on, or describe, the pool itself. */
const POOL_ONLY: ReadonlySet<PropertyKey> = new Set(["end", "close", "options", "parameters"]);

/**
 * The database handle every module uses: inside `inTransaction` or `inSnapshot` it is
 * that transaction, also in the functions called from there; elsewhere it is the pool.
 * It throws once the transaction it was started in has ended. `sql.begin` throws:
 * a transaction it opened would not be followed.
 */
export const sql: postgres.Sql = new Proxy(pool, {
  apply(_target, _this, args: Parameters<typeof pool>) {
    const open = current.getStore();
    if (!open) return pool(...args);
    if (open.ended) throw endedError();
    return guarded(open, open.tx(...args));
  },
  get(target, prop) {
    if (prop === "begin") {
      return () => {
        throw new Error("sql.begin is not available: use inTransaction or inSnapshot");
      };
    }
    const open = current.getStore();
    if (!open || POOL_ONLY.has(prop)) return Reflect.get(target, prop);
    if (OWN_CONNECTION.has(prop)) {
      throw new Error(`sql.${String(prop)} takes a connection of its own: not available inside a transaction`);
    }
    const member = Reflect.get(open.tx, prop);
    return prop === "unsafe" || prop === "file"
      ? (...args: unknown[]) => guarded(open, member(...args))
      : member;
  },
});

/**
 * What a transaction whose connection has closed waits for, unsettled. postgres.js has rejected `begin`
 * by then, but would still send the COMMIT or ROLLBACK on the closed connection, which
 * throws outside any promise (3.4.9: `socket` is null) and ends the process.
 */
const never = () => new Promise<never>(() => {});

async function transaction<T>(mode: string, fn: () => Promise<T>): Promise<T> {
  const joined = current.getStore();
  if (joined) {
    if (joined.ended) throw endedError();
    return fn();
  }
  const open: OpenTransaction = { tx: undefined!, ended: false };
  let lost = false;
  try {
    return (await pool.begin(mode, async (tx) => {
      open.tx = tx;
      try {
        const result = await current.run(open, fn);
        open.ended = true; // before the commit is sent
        if (lost) await never();
        return result;
      } catch (e) {
        open.ended = true;
        // A query fails just before its connection is reported closed.
        await new Promise((r) => setTimeout(r, 0));
        if (lost) await never();
        throw e;
      }
    })) as T;
  } catch (e) {
    lost = true; // when `fn` still runs: its connection closed
    throw e;
  } finally {
    open.ended = true;
  }
}

/**
 * Run `fn` in one transaction: it commits when `fn` resolves, and rolls back when `fn`
 * throws or any query in it failed, even one whose error `fn` caught. `read committed`,
 * so a run that waited for a lock sees what the one before it committed. Joins an open
 * transaction or snapshot instead of opening its own.
 */
export function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
  return transaction("isolation level read committed", fn);
}

/** Run `fn` with every query reading one read-only snapshot. Joins an open transaction or snapshot. */
export function inSnapshot<T>(fn: () => Promise<T>): Promise<T> {
  return transaction("isolation level repeatable read read only", fn);
}

/** How the pool's TLS was set up, for the server's `Database TLS:` boot line. */
export const dbTlsNotes: readonly string[] = opened.notes;

export async function closeDb() {
  await pool.end();
}
