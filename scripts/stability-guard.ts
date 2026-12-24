/** Which databases check-index-stability.ts may be pointed at. Import-safe: opens no connection. */
import { isIPv4 } from "node:net";
import { userInfo } from "node:os";
import { DEFAULT_DATABASE_URL } from "../src/db/postgres-connection.ts";

type Env = Record<string, string | undefined>;

/** Host (every loopback spelling is `127.0.0.1`), port and database name: what makes two URLs the same database. */
interface Database {
  host: string;
  port: number;
  database: string;
}

/** What another URL may name. One that is written oddly gives several candidates for a part. */
interface Candidates {
  hosts: string[];
  ports: number[];
  databases: string[];
}

const LOOPBACK = "127.0.0.1";
const LOOPBACK_NAME = /^(?:(?:.+\.)?localhost|localhost\.localdomain|localhost6|ip6-localhost|ip6-loopback)$/;

/** The host in one spelling, or null when it cannot be read as one. `/…` is a socket directory. */
function normalHost(raw: string): string | null {
  if (raw.startsWith("/")) return LOOPBACK;
  let host: string;
  try {
    // An http URL, unlike a postgres one, brings `127.1`, `0x7f.1` and long IPv6 forms to normal form.
    host = new URL(`http://${raw}/`).hostname.replace(/\.$/, "");
  } catch {
    return null;
  }
  const mapped = /^\[::ffff:([0-9a-f]+):([0-9a-f]+)\]$/.exec(host);
  if (mapped) {
    const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
    host = [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }
  const local = host === "[::1]" || host === "[::]" || host === "0.0.0.0" || (isIPv4(host) && host.startsWith("127."));
  return local || LOOPBACK_NAME.test(host) ? LOOPBACK : host;
}

/** A comma before the `@` is harmless: postgres.js looks for a host list after the first `@` only. */
const PLAIN_URL = /^(?:postgres|postgresql):\/\/(?:([^\s@/?#\\]+)@)?([^\s@/?#,\\:]+):([1-9]\d{0,4})\/([A-Za-z0-9_-]+)$/i;
/** Labels of letters, digits, `-` and `_`; the last starts with a letter, since `127.1` and `0x7f.1` are addresses. */
const HOST_NAME = /^(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?\.)*[a-z](?:[a-z0-9_-]*[a-z0-9_])?$/i;

/** Postgres cuts a longer database name to this many bytes, so two that differ later are one database. */
const MAX_NAME_BYTES = 63;
const asPostgresCuts = (name: string) => Buffer.from(name).subarray(0, MAX_NAME_BYTES).toString("latin1");

/** Whether postgres.js can percent-decode the user and the password. */
function decodes(credentials: string): boolean {
  try {
    decodeURIComponent(credentials);
    return true;
  } catch {
    return false;
  }
}

/** The database a plain URL names; null when a part is missing, or postgres.js could read it another way. */
function readPlain(url: string): Database | null {
  const parts = PLAIN_URL.exec(url);
  if (!parts) return null;
  const [, credentials = "", name, port, database] = parts;
  if (!(isIPv4(name) || HOST_NAME.test(name)) || Number(port) > 65535 || !decodes(credentials)) return null;
  const host = normalHost(name);
  return host ? { host, port: Number(port), database } : null;
}

/**
 * Every database a URL of any spelling may name, with the PG* variables postgres.js fills
 * gaps from. Null when a part cannot be read, so that nothing can be ruled out.
 */
function readLoosely(raw: string, env: Env): Candidates | null {
  const text = raw.replace(/[\t\r\n]/g, "").trim();
  if (/[\x00-\x1f]/.test(text)) return null; // `new URL` drops these at the end and encodes them elsewhere
  const url = /^(?:postgres|postgresql):\/\/([^/?#]*)((?:\/[^?#]*)?)(?:\?+([^#]*))?(#.*)?$/i.exec(text);
  if (!url) return null;
  const [, authority, path, query = "", fragment = ""] = url;
  // An `@` here: an unencoded `/`, `?` or `#` in the password ended the authority early.
  if (`${path}${query}${fragment}`.includes("@")) return null;
  const params = new URLSearchParams(query);
  const at = authority.lastIndexOf("@");
  const hosts: string[] = [];
  const ports: number[] = params.getAll("port").map(Number);
  try {
    const list = [decodeURIComponent(authority.slice(at + 1)) || env.PGHOST || "localhost", ...params.getAll("host")];
    for (const entry of list.join(",").split(",")) {
      const [, name, port] = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(entry.trim()) ?? [];
      const host = name ? normalHost(name) : null;
      if (!host) return null;
      hosts.push(host);
      ports.push(Number(port || env.PGPORT || 5432));
    }
    const database = decodeURIComponent(path.slice(1));
    // `new URL` resolves `.` and `..`, also percent-encoded: `/x/../name` is `/name`, `/.` is no name at all.
    if (/[/\\]|^\.\.?$/.test(database)) return null;
    const databases = [...params.getAll("database"), ...params.getAll("dbname"), path.slice(1), database];
    if (path.length <= 1) {
      const user = decodeURIComponent(authority.slice(0, Math.max(at, 0)).split(":")[0]);
      databases.push(env.PGDATABASE || user || env.PGUSERNAME || env.PGUSER || userInfo().username);
    }
    return ports.some(Number.isNaN) ? null : { hosts, ports, databases };
  } catch {
    return null;
  }
}

const mayBe = (db: Database, other: Candidates) =>
  other.hosts.includes(db.host) && other.ports.includes(db.port) && other.databases.map(asPostgresCuts).includes(asPostgresCuts(db.database));

/**
 * Why the script must not run on `url`, or null when it may: `url` must be plain, and be
 * neither the shared default nor what DATABASE_URL or DB_URL in `env` names. A name that
 * only DNS or /etc/hosts ties to this machine is not recognised as this machine.
 */
export function refusalFor(url: string, env: Env = process.env, shared: string = DEFAULT_DATABASE_URL): string | null {
  const db = readPlain(url);
  if (!db) {
    return (
      "Refused: write the database URL as postgresql://user:password@host:port/database. One host (a name, or an IPv4 " +
      "address such as 127.0.0.1), a port, a database name of letters, digits, _ and -, and nothing after it. " +
      "Percent-encode special characters in the user and the password: @ is %40, / is %2F, % is %25."
    );
  }
  const standard = readLoosely(shared, {});
  if (!standard || mayBe(db, standard)) return "Refused: this is the shared default database. Use a throwaway one.";
  for (const name of ["DATABASE_URL", "DB_URL"]) {
    const configured = env[name];
    if (!configured) continue;
    const other = readLoosely(configured, env);
    if (!other) return `Refused: ${name} is set to something this script cannot read, so it may name this database. Unset it for this run.`;
    if (mayBe(db, other)) return `Refused: this is the database ${name} already names. Use a throwaway one.`;
  }
  return null;
}
