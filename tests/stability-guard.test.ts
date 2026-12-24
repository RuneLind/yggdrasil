import { describe, test, expect } from "bun:test";
import { refusalFor } from "../scripts/stability-guard.ts";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";

/**
 * Which databases `bun run check:stability` may be pointed at. Only the function is called:
 * nothing here connects, and no URL near the shared database is handed to the script.
 */
const at = (rest: string) => `postgresql://u:p@${rest}`;
const SHARED = /shared default database/;
const NOT_PLAIN = /write the database URL as/;

/** What postgres.js reads from a URL, without the PG* variables; no query is sent, so nothing connects. */
function driverReads(url: string): string {
  const saved = Object.entries(process.env).filter(([k]) => k.startsWith("PG"));
  for (const [k] of saved) delete process.env[k];
  try {
    const { host, port, database } = openPostgres(url).sql.options;
    return `${host}:${port}/${database}`;
  } finally {
    Object.assign(process.env, Object.fromEntries(saved));
  }
}

describe("the database argument", () => {
  const refused: [string, string, RegExp, Record<string, string>?][] = [
    ["the default itself", DEFAULT_DATABASE_URL, SHARED],
    ["another user", "postgres://someone@127.0.0.1:5435/muninn", SHARED],
    ["localhost", at("localhost:5435/muninn"), SHARED],
    ["LOCALHOST", at("LOCALHOST:5435/muninn"), SHARED],
    ["a name under localhost", at("db.localhost:5435/muninn"), SHARED],
    ["another loopback address", at("127.0.0.2:5435/muninn"), SHARED],
    ["0.0.0.0", at("0.0.0.0:5435/muninn"), SHARED],
    ["a trailing dot", at("localhost.:5435/muninn"), NOT_PLAIN],
    ["a short address", at("127.1:5435/muninn"), NOT_PLAIN],
    ["a hexadecimal address", at("0x7f.1:5435/muninn"), NOT_PLAIN],
    ["a hexadecimal last part", at("127.0x1:5435/muninn"), NOT_PLAIN],
    ["one number", at("2130706433:5435/muninn"), NOT_PLAIN],
    ["leading zeros", at("127.0.0.01:5435/muninn"), NOT_PLAIN],
    ["IPv6 loopback", at("[::1]:5435/muninn"), NOT_PLAIN],
    ["IPv4 in IPv6", at("[::ffff:127.0.0.1]:5435/muninn"), NOT_PLAIN],
    ["a percent-encoded host", at("%6Cocalhost:5435/muninn"), NOT_PLAIN],
    ["a host list", at("127.0.0.1,localhost:5435/muninn"), NOT_PLAIN],
    ["a host list with ports", at("127.0.0.1:1,localhost:5435/muninn"), NOT_PLAIN],
    ["a database parameter", at("127.0.0.1:5435/nope?database=muninn"), NOT_PLAIN],
    ["a harmless parameter", at("127.0.0.1:6000/scratch?sslmode=disable"), NOT_PLAIN],
    ["a fragment", at("127.0.0.1:6000/scratch#x"), NOT_PLAIN],
    ["no port, with PGPORT", at("127.0.0.1/muninn"), NOT_PLAIN, { PGPORT: "5435" }],
    ["no database, with PGDATABASE", at("127.0.0.1:5435"), NOT_PLAIN, { PGDATABASE: "muninn" }],
    ["an empty path, the user's name", "postgresql://muninn:p@127.0.0.1:5435/", NOT_PLAIN],
    ["no host, with PGHOST", "postgresql:///muninn", NOT_PLAIN, { PGHOST: "127.0.0.1", PGPORT: "5435" }],
    ["a port with a leading zero", at("127.0.0.1:05435/muninn"), NOT_PLAIN],
    ["a port out of range", at("127.0.0.1:70971/muninn"), NOT_PLAIN],
    ["a percent-encoded database", at("127.0.0.1:5435/%6Duninn"), NOT_PLAIN],
    ["an unencoded @ in the password", "postgresql://u:p@x@127.0.0.1:5435/muninn", NOT_PLAIN],
    ["a line break", at("127.0.0.1:5435/mun\ninn"), NOT_PLAIN],
    ["another scheme", "mysql://u:p@127.0.0.1:5435/muninn", NOT_PLAIN],
    ["no URL", "muninn", NOT_PLAIN],
  ];
  test.each(refused)("refuses %s", (_, url, reason, env = {}) => {
    expect(refusalFor(url, env)).toMatch(reason);
  });

  test("does not print the password of a URL it refuses", () => {
    const refusal = refusalFor("postgresql://u:hemmelig@127.0.0.1:70971/scratch", {});
    expect(refusal).toBeString();
    expect(refusal).not.toContain("hemmelig");
  });

  const accepted: [string, string][] = [
    ["an address", at("127.0.0.1:55012/postgres")],
    ["localhost", at("localhost:55012/ygg_scratch-1")],
    ["capitals", "POSTGRES://u:p@LocalHost:55012/scratch"],
    ["no password", "postgres://u@127.0.0.1:55012/scratch"],
    ["no user", "postgres://127.0.0.1:55012/scratch"],
    ["an encoded password", at("127.0.0.1:55012/scratch").replace(":p@", ":p%40%2F@")],
    ["another host with the default's port and database", at("db-1.example.no:5435/muninn")],
    ["another address with the default's port and database", at("10.0.0.5:5435/muninn")],
    ["the default's database name on another port", at("127.0.0.1:55012/muninn")],
  ];
  test.each(accepted)("accepts %s", (_, url) => {
    expect(refusalFor(url, {})).toBeNull();
  });

  test("the driver reads an accepted URL as the host, port and database it names", () => {
    expect(driverReads(at("LocalHost:55012/scratch"))).toBe("LocalHost:55012/scratch");
    expect(driverReads("postgres://127.0.0.1:55012/ygg_scratch-1")).toBe("127.0.0.1:55012/ygg_scratch-1");
  });

  // Commas beside what looks like a host list, and characters `new URL` or String.replace treat specially.
  const credentials = [
    "u:a,b", "u:,", "u:,,", "u:a,b,c", "u:h:1,h:2", "u:127.0.0.1:5435,", "u:x,127.0.0.1:5435", "u:127.0.0.1,localhost",
    "a,b:p", "a,b", ",", "h:5435,h:5435", "u:a%2Cb", "u:a%40b%2Fc%3Fd%23e%5C", "u:$&,$'", "u:a;b=c|d", "u:[a],b",
  ];
  test.each(credentials)("accepts %s before the @, which the driver reads past", (user) => {
    const url = `postgresql://${user}@127.0.0.1:55012/scratch`;
    expect(driverReads(url)).toBe("127.0.0.1:55012/scratch");
    expect(refusalFor(url, {})).toBeNull();
    expect(refusalFor(`postgresql://${user}@127.0.0.1:5435/muninn`, {})).toMatch(SHARED);
  });

  // The last four: a `%` that starts no escape, or one whose byte is not UTF-8, on which postgres.js throws.
  test.each(["u:a/b", "u:a?b", "u:a#b", "u:a@b", "u:a\\b", "u:a b", "u:a,b@c", "a/b:p", "u:50%", "u:a%zz", "u%:p", "u:%ff"])(
    "refuses %s before the @, and says to percent-encode it",
    (user) => {
      const refusal = refusalFor(`postgresql://${user}@127.0.0.1:55012/scratch`, {});
      expect(refusal).toMatch(NOT_PLAIN);
      expect(refusal).toContain("Percent-encode special characters in the user and the password");
    },
  );
});

describe("the databases the environment names", () => {
  const url = at("127.0.0.1:6000/scratch");
  const MAY_BE = /already names/;
  const UNREADABLE = /cannot read/;
  const same: [string, Record<string, string>, RegExp][] = [
    ["DATABASE_URL", { DATABASE_URL: url }, MAY_BE],
    ["DB_URL", { DB_URL: url }, MAY_BE],
    ["DB_URL behind another DATABASE_URL", { DATABASE_URL: at("h:1/d"), DB_URL: url }, MAY_BE],
    ["DATABASE_URL before another DB_URL", { DATABASE_URL: url, DB_URL: at("h:1/d") }, MAY_BE],
    ...[
      "LOCALHOST:6000", "localhost.:6000", "127.1:6000", "0x7f.1:6000", "0.0.0.0:6000", "[::1]:6000", "[::]:6000",
      "[::ffff:127.0.0.1]:6000", "[0:0:0:0:0:0:0:1]:6000", "%6Cocalhost:6000", "h:1,localhost:6000", "127.0.0.1:06000",
    ].map((host): [string, Record<string, string>, RegExp] => [host, { DATABASE_URL: at(`${host}/scratch`) }, MAY_BE]),
    ["a database parameter", { DATABASE_URL: at("127.0.0.1:6000/x?database=scratch") }, MAY_BE],
    ["ssl parameters after ??", { DB_URL: at("127.0.0.1:6000/scratch??sslmode=disable") }, MAY_BE],
    ["an encoded database", { DATABASE_URL: at("127.0.0.1:6000/%73cratch") }, MAY_BE],
    ["a port from PGPORT", { DATABASE_URL: at("127.0.0.1/scratch"), PGPORT: "6000" }, MAY_BE],
    ["a host from PGHOST", { DATABASE_URL: "postgresql:///scratch", PGHOST: "localhost", PGPORT: "6000" }, MAY_BE],
    ["a socket directory", { DATABASE_URL: "postgresql:///scratch", PGHOST: "/tmp", PGPORT: "6000" }, MAY_BE],
    ["a database from PGDATABASE", { DATABASE_URL: at("127.0.0.1:6000"), PGDATABASE: "scratch" }, MAY_BE],
    ["the user's name as database", { DATABASE_URL: "postgresql://scratch:p@127.0.0.1:6000/" }, MAY_BE],
    ["white space", { DATABASE_URL: ` ${at("127.0.0.1:6000/scra\ntch")}\n` }, MAY_BE],
    ["a JDBC URL", { DB_URL: "jdbc:postgresql://127.0.0.1:6000/scratch" }, UNREADABLE],
    ["an unencoded / in the password", { DATABASE_URL: "postgresql://u:6001/w@127.0.0.1:6000/scratch" }, UNREADABLE],
    ["a port that is no number", { DATABASE_URL: at("127.0.0.1/scratch"), PGPORT: "6000,6001" }, UNREADABLE],
    ["a host that is none", { DATABASE_URL: at("127.0.0.1.7:6000/scratch") }, UNREADABLE],
  ];
  test.each(same)("refuses %s", (_, env, reason) => {
    expect(refusalFor(url, env)).toMatch(reason);
  });

  // Path, the database postgres.js reads from it, and the answer when `scratch` is asked for.
  const paths: [string, string, RegExp | null][] = [
    ["/scratch", "scratch", MAY_BE],
    ["/./scratch", "scratch", UNREADABLE],
    ["/../scratch", "scratch", UNREADABLE],
    ["/x/../scratch", "scratch", UNREADABLE],
    ["/x/y/../../scratch", "scratch", UNREADABLE],
    ["/%2e/scratch", "scratch", UNREADABLE],
    ["/%2E%2e/scratch", "scratch", UNREADABLE],
    ["/x/%2e%2E/scratch", "scratch", UNREADABLE],
    ["/x/.%2e/scratch", "scratch", UNREADABLE],
    ["/.\t/scratch", "scratch", UNREADABLE],
    ["/scratch\x01", "scratch", UNREADABLE],
    ["/scratch \x1f ", "scratch", UNREADABLE],
    ["/.", "u", UNREADABLE],
    ["/..", "u", UNREADABLE],
    ["/%2e", "u", UNREADABLE],
    ["/scratch/..", "u", UNREADABLE],
    ["/scratch/.", "scratch/", UNREADABLE],
    ["//scratch", "/scratch", UNREADABLE],
    [String.raw`/x\..\scratch`, String.raw`x\..\scratch`, UNREADABLE],
    ["/x%2F..%2Fscratch", "x%2F..%2Fscratch", UNREADABLE],
    ["/x%5C..%5Cscratch", "x%5C..%5Cscratch", UNREADABLE],
    ["/%", "%", UNREADABLE],
    ["/other", "other", null],
    ["/my.db", "my.db", null],
    ["/..x", "..x", null],
  ];
  test.each(paths)("the path %j: the driver reads %j", (path, database, reason) => {
    const configured = at(`127.0.0.1:6000${path}`);
    expect(driverReads(configured)).toBe(`127.0.0.1:6000/${database}`);
    const refusal = refusalFor(url, { DATABASE_URL: configured });
    if (reason) expect(refusal).toMatch(reason);
    else expect(refusal).toBeNull();
  });

  // Postgres cuts a name to 63 bytes, so these are one database there.
  const LONG = "d".repeat(63);
  test.each([
    ["the configured name is longer", LONG, `${LONG}x`, true],
    ["the argument is longer", `${LONG}x`, LONG, true],
    ["both are longer and differ after 63", `${LONG}x`, `${LONG}y`, true],
    ["they differ at character 63", LONG, `${LONG.slice(1)}xy`, false],
  ])("a long database name: %s", (_, asked, configured, same) => {
    const refusal = refusalFor(at(`127.0.0.1:6000/${asked}`), { DATABASE_URL: at(`127.0.0.1:6000/${configured}`) });
    if (same) expect(refusal).toMatch(MAY_BE);
    else expect(refusal).toBeNull();
  });

  const other: [string, Record<string, string>][] = [
    ["unset", {}],
    ["empty", { DATABASE_URL: "", DB_URL: "" }],
    ["another port", { DATABASE_URL: at("127.0.0.1:6001/scratch") }],
    ["another database", { DATABASE_URL: at("127.0.0.1:6000/other") }],
    ["another host", { DB_URL: at("10.0.0.5:6000/scratch?sslmode=verify-ca") }],
    ["a host from PGHOST that is another", { DATABASE_URL: "postgresql:///scratch", PGHOST: "10.0.0.5", PGPORT: "6000" }],
    ["PG* variables that a full URL does not use", { DATABASE_URL: at("h:1/d"), PGHOST: "127.0.0.1", PGPORT: "6000", PGDATABASE: "scratch" }],
  ];
  test.each(other)("accepts when they are %s", (_, env) => {
    expect(refusalFor(url, env)).toBeNull();
  });
});
