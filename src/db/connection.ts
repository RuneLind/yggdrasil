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
  // In the same step that drops the socket, so no code of ours runs in between.
  onclose: (connection) => transactionOn.get(connection)?.lose(),
});
const pool = opened.sql;

interface OpenTransaction {
  tx: postgres.TransactionSql;
  /** Set once the transaction's function has settled or its connection is lost. */
  ended: boolean;
  lost: boolean;
  lose: () => void;
  /** Pending for a moment after a query failed on the client's side, which can mean that the connection is closing. */
  closing?: Promise<void>;
}

/** The transaction last begun on each of the pool's connections, finished or not, by postgres.js's connection id. */
const transactionOn = new Map<number, OpenTransaction>();

/** The transaction the running code was started in, if any. */
const current = new AsyncLocalStorage<OpenTransaction>();

function endedError(open: OpenTransaction): Error {
  return new Error(
    open.lost
      ? "sql used after its transaction lost its connection"
      : "sql used after its transaction ended: a query was not awaited inside inTransaction/inSnapshot",
  );
}

/**
 * postgres.js sends a query when it is first awaited, not when it is built, so one
 * built inside the transaction and awaited after it would run on a connection that may
 * by then serve another caller's transaction. Checks again at the moment of sending.
 *
 * A socket error fails the running query a moment before the connection closes. What
 * postgres.js is given in between stays in the connection's queue and blocks it for its
 * next user, so after any failure that is not the server's answer the next query waits.
 */
function guarded<T>(open: OpenTransaction, value: T): T {
  if (value instanceof Promise && "handler" in value) {
    const query = value as unknown as { handler: (q: { reject: (e: Error) => void }) => void };
    const send = query.handler;
    query.handler = (q) => {
      const reject = q.reject;
      const sendOrReject = () => {
        if (open.ended) return reject(endedError(open));
        q.reject = (e) => {
          if (!(e instanceof pool.PostgresError)) {
            open.closing ??= new Promise<void>((r) => setTimeout(r, 0)).then(() => void (open.closing = undefined));
          }
          reject(e);
        };
        send(q);
      };
      if (open.closing) void open.closing.then(sendOrReject);
      else sendOrReject();
    };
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
    if (open.ended) throw endedError(open);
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
 * `pool.begin`, with `open` entered in `transactionOn` when BEGIN goes out. postgres.js
 * names a query's connection to its `onexecute` hook, and to the `debug` option, which
 * cannot tell whose BEGIN it is. `begin` sets that hook on the BEGIN it makes with
 * `pool.unsafe` before its first await.
 */
function begin<T>(open: OpenTransaction, mode: string, fn: (tx: postgres.TransactionSql) => Promise<T>) {
  type Hook = { onexecute: (connection: { id: number }) => unknown };
  let followed = false;
  const unsafe = pool.unsafe as (text: string, args: never[], options: Hook) => unknown;
  const hooked: typeof unsafe = (text, args, options) =>
    unsafe(text, args, {
      ...options,
      onexecute(connection) {
        followed = true;
        transactionOn.set(connection.id, open);
        return options.onexecute(connection);
      },
    });
  pool.unsafe = hooked as typeof pool.unsafe;
  try {
    return pool.begin(mode, (tx) => {
      if (!followed) throw new Error("postgres.js did not say which connection the transaction runs on");
      return fn(tx);
    });
  } finally {
    pool.unsafe = unsafe as typeof pool.unsafe;
  }
}

/**
 * The end of `fn` makes postgres.js send COMMIT or ROLLBACK. On a closed connection that
 * throws outside any promise (3.4.9: `socket` is null) and ends the process, so once the
 * connection is lost, `begin`'s callback never settles and the caller gets `lost`.
 */
async function transaction<T>(mode: string, fn: () => Promise<T>): Promise<T> {
  const joined = current.getStore();
  if (joined) {
    if (joined.ended) throw endedError(joined);
    return fn();
  }
  const lost = Promise.withResolvers<never>();
  const open: OpenTransaction = {
    tx: undefined!,
    ended: false,
    lost: false,
    lose() {
      open.ended = open.lost = true;
      const message = "CONNECTION_CLOSED: the database connection was lost during a transaction";
      lost.reject(Object.assign(new Error(message), { code: "CONNECTION_CLOSED" }));
    },
  };
  const never = new Promise<never>(() => {});
  try {
    const done = begin(open, mode, async (tx) => {
      if (open.lost) return never;
      open.tx = tx;
      try {
        return await current.run(open, fn);
      } finally {
        open.ended = true; // before the commit is sent
        if (open.closing) await open.closing;
        // From here to the COMMIT there are only microtasks, and no connection closes between those.
        if (open.lost) await never;
      }
    });
    return (await Promise.race([done, lost.promise])) as T;
  } finally {
    open.ended = true;
    open.lose = () => {}; // a later close of the connection, an idle one for example, is not this transaction's loss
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
