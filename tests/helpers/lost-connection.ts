// Test entry: run one transaction, drop its connection at one exact step, and print what
// the caller got, what was thrown outside every promise, and whether the pool still works.
// argv: <when the connection is lost> <how the transaction's function ends>.
import net from "node:net";
import { inTransaction, sql } from "../../src/db/connection.ts";
import { openPostgres } from "../../src/db/postgres-connection.ts";

const [when, how] = process.argv.slice(2);
const LOCK = Math.floor(Math.random() * 2 ** 31);

const uncaught: string[] = [];
process.on("uncaughtException", (e) => void uncaught.push(String(e)));
process.on("unhandledRejection", (e) => void uncaught.push(`unhandled: ${e}`));

/** What to do right after the transaction's socket has sent, or its owner has handled, a text. */
const after: { sent?: [string, () => void]; answered?: [string, () => void] } = {};
let socket: net.Socket;
let dropped = 0;

/** The connection closes in this very step: postgres.js handles `close` before any other code runs. */
const drop = () => {
  dropped++;
  const s = socket;
  s.destroy();
  s.emit("close", false);
};
/** A socket error, with its events when and in the order the runtime sends them. */
const fail = () => {
  dropped++;
  socket.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
};

const { write, emit } = net.Socket.prototype;
const fire = (kind: keyof typeof after, bytes: unknown) => {
  const step = after[kind];
  if (!step || !Buffer.from(bytes as Uint8Array).includes(step[0])) return;
  delete after[kind];
  step[1]();
};
net.Socket.prototype.write = function (this: net.Socket, ...args: any[]) {
  if (Buffer.from(args[0]).includes("begin isolation")) socket = this;
  const result = (write as Function).apply(this, args);
  if (this === socket) fire("sent", args[0]);
  return result;
} as typeof write;
net.Socket.prototype.emit = function (this: net.Socket, event: string, ...args: any[]) {
  const result = (emit as Function).call(this, event, ...args);
  if (this === socket && event === "data") fire("answered", args[0]);
  return result;
} as typeof emit;

const RUNNING = "SELECT pg_sleep(0.2)";
const running = () => sql.unsafe(RUNNING);
const nextTick = (step: () => void) => () => process.nextTick(step); // not inside postgres.js's own write
let pid: number;
/** What the function does last before `ends`: it loses the connection, or prepares for that to happen at the function's end. */
const steps: Record<string, () => Promise<unknown> | void> = {
  "BEGIN sent": () => {},
  "BEGIN answered": () => {},
  "between queries": drop,
  "before a query goes out": () => {
    const query = sql`SELECT 1`.execute(); // sent one microtask from now
    drop();
    return query;
  },
  // An immediate set here runs before the one in which postgres.js writes what it is given after it.
  "query queued": () => (setImmediate(drop), running()),
  "during a query": () => ((after.sent = [RUNNING, nextTick(drop)]), running()),
  "during a query, by a socket error": () => ((after.sent = [RUNNING, nextTick(fail)]), running()),
  "during a query, by the server": () => {
    after.sent = [RUNNING, () => (dropped++, void other`SELECT pg_terminate_backend(${pid})`.execute())];
    return running();
  },
  "with the last answer": () => ((after.answered = ["last answer", drop]), sql.unsafe("SELECT 'last answer'")),
  "end queued": () => void setImmediate(drop),
  "end sent": () => void (after.sent = [how === "throws" ? "rollback" : "commit", nextTick(drop)]),
  "end answered": () => void (after.answered = [how === "throws" ? "ROLLBACK\0" : "COMMIT\0", drop]),
  "after it": () => {},
};
const nothing = () => {};
let called = false;
/** The function's first query. Returns its last step. */
async function enter() {
  called = true;
  [{ pid }] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(${LOCK})`;
  return steps[when];
}
/**
 * The transaction's function. No await more than needed after the step: postgres.js rejects
 * `begin` some microtasks after the connection has closed, and the function must end before.
 */
const ends: Record<string, () => Promise<void>> = {
  "resolves": async () => {
    const step = await enter();
    await step();
  },
  "throws": async () => {
    const step = await enter();
    await step();
    throw new Error("own failure");
  },
  "catches, resolves": async () => {
    const step = await enter();
    await step()?.catch(nothing);
  },
  "catches, queries again": async () => {
    const step = await enter();
    await step()?.catch(nothing);
    for (let i = 0; i < 3; i++) await sql`SELECT 1`.catch(nothing);
  },
  "never settles": async () => {
    const step = await enter();
    await step()?.catch(nothing);
    await new Promise(nothing);
  },
};

const { sql: other } = openPostgres(process.env.DATABASE_URL!, { max: 1 });
await other`SELECT 1`;
/** Long, so that a slow machine is not taken for a hang. Past postgres.js's own 10 s for a connection that never answers. */
const HANG_MS = 15_000;
const outcome = (work: Promise<unknown>) =>
  Promise.race([work, Bun.sleep(HANG_MS).then(() => "still waiting")]).then(String, (e) => `rejects: ${e.message}`);

if (when === "BEGIN sent") after.sent = ["begin isolation", nextTick(drop)];
if (when === "BEGIN answered") after.answered = ["BEGIN\0", drop];
const caller = await outcome(inTransaction(ends[how]).then(() => "resolves"));
if (when === "after it") drop();
await Bun.sleep(20);

// postgres.js answers the first query on a reopened connection with the server's old FATAL error.
if (when.endsWith("by the server")) await outcome(Promise.allSettled(Array.from({ length: sql.options.max }, () => sql`SELECT 1`)));
// Not asked where the loss came between a query and its write: postgres.js 3.4.9 keeps the unsent
// bytes, and that connection sends nothing more until they have grown to 1024. So does one that a
// plain pool query was queued on.
const askEveryConnection = () => outcome(
  Promise.all(
    Array.from({ length: 2 * sql.options.max }, (_, i) =>
      i % 2 ? sql`SELECT 1` : inTransaction(async () => (await sql`SELECT 1`, await sql`SELECT ${i}::int`)),
    ),
  ).then(() => "works"),
);
let pool = when.endsWith("queued") ? "not checked" : await askEveryConnection();
// Once more: on a loaded machine about one login in 5000 gets no answer (Bun 1.4.2, plain
// postgres.js). A connection that is stuck fails the second time too.
if (pool.includes("CONNECT_TIMEOUT")) pool = await askEveryConnection();
const lock = await outcome(other`SELECT pg_advisory_lock(${LOCK})`.then(() => "free"));
console.log(JSON.stringify({ caller, called, dropped, uncaught, pool, lock }));
process.exit(0);
