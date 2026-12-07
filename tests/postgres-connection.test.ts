/**
 * The nais URL translation. Every case here is about a shape the platform can
 * actually inject — the failure this module exists for is that postgres.js
 * forwards an SSL query parameter into the Postgres startup packet, which
 * aborts the connection with `unrecognized configuration parameter "sslcert"`.
 *
 * Ported from muninn's `db/postgres-connection.test.ts`; the "generated
 * certificate trio" block below adds a pass over real PEM files from openssl.
 */
import { describe, expect, test } from "bun:test";
import {
  parsePostgresUrl,
  buildSslOption,
  resolvePostgresConnection,
  openPostgres,
  resolveCliDatabaseUrl,
} from "../src/db/postgres-connection.ts";

/** The shape nais injects for a private-IP Cloud SQL instance, verbatim modulo
 *  the credentials and the secret path. */
const NAIS_URL =
  "postgresql://muninn:hunter2@10.11.12.13:5432/muninn" +
  "?sslcert=%2Fvar%2Frun%2Fsecrets%2Fcert.pem" +
  "&sslkey=%2Fvar%2Frun%2Fsecrets%2Fkey.pem" +
  "&sslrootcert=%2Fvar%2Frun%2Fsecrets%2Froot.pem" +
  "&sslmode=verify-ca";

const files: Record<string, string> = {
  "/var/run/secrets/cert.pem": "CERT",
  "/var/run/secrets/key.pem": "KEY",
  "/var/run/secrets/root.pem": "ROOT",
};
const readFake = (path: string): string => {
  const found = files[path];
  if (found === undefined) throw new Error("ENOENT");
  return found;
};

describe("parsePostgresUrl", () => {
  test("strips every ssl parameter and percent-decodes the paths", () => {
    const parsed = parsePostgresUrl(NAIS_URL);
    expect(parsed.url).toBe("postgresql://muninn:hunter2@10.11.12.13:5432/muninn");
    expect(parsed.sslmode).toBe("verify-ca");
    expect(parsed.sslcert).toBe("/var/run/secrets/cert.pem");
    expect(parsed.sslkey).toBe("/var/run/secrets/key.pem");
    expect(parsed.sslrootcert).toBe("/var/run/secrets/root.pem");
    expect(parsed.hostIsIp).toBe(true);
  });

  test("repairs the double question mark nais has been observed to inject", () => {
    const parsed = parsePostgresUrl(
      "postgresql://u:p@10.0.0.1:5432/db??sslcert=%2Fc.pem&sslmode=verify-ca",
    );
    expect(parsed.url).toBe("postgresql://u:p@10.0.0.1:5432/db");
    expect(parsed.sslcert).toBe("/c.pem");
    expect(parsed.sslmode).toBe("verify-ca");
  });

  test("drops unconsumed ssl-family parameters but keeps real startup ones", () => {
    // `sslkey_pk8` is the JDBC copy of the key; `options` is a genuine startup
    // parameter and postgres.js forwarding it is correct.
    const parsed = parsePostgresUrl(
      "postgresql://u:p@h:5432/db?sslkey_pk8=%2Fk.pk8&options=-c%20statement_timeout%3D5s",
    );
    expect(parsed.dropped).toEqual(["sslkey_pk8"]);
    expect(new URL(parsed.url).searchParams.get("options")).toBe("-c statement_timeout=5s");
  });

  test("keeps sslnegotiation, which postgres.js reads itself", () => {
    const parsed = parsePostgresUrl("postgresql://u:p@h:5432/db?sslnegotiation=direct");
    expect(parsed.dropped).toEqual([]);
    expect(new URL(parsed.url).searchParams.get("sslnegotiation")).toBe("direct");
  });

  test("a hostname is not an IP", () => {
    expect(parsePostgresUrl("postgresql://u:p@db.example:5432/x").hostIsIp).toBe(false);
    expect(parsePostgresUrl("postgresql://u:p@[::1]:5432/x").hostIsIp).toBe(true);
  });

  test("a repeated parameter takes the LAST value, as libpq does", () => {
    // First-wins would be a silent DOWNGRADE here: `disable` then `verify-ca`
    // read as `disable` connects in plaintext to a server the URL asked to
    // verify.
    expect(parsePostgresUrl("postgresql://u:p@h/db?sslmode=disable&sslmode=verify-ca").sslmode)
      .toBe("verify-ca");
    expect(parsePostgresUrl("postgresql://u:p@h/db?sslmode=require&sslmode=disable").sslmode)
      .toBe("disable");
  });

  test("ssl parameters are stripped case-insensitively", () => {
    // URLSearchParams is case-sensitive, so an uppercase spelling would survive
    // into the startup packet — the very failure this module removes.
    const parsed = parsePostgresUrl(
      "postgresql://u:p@h/db?SSLMODE=verify-ca&SSLRootCert=%2Fr.pem&SSLKEY_PK8=%2Fk",
    );
    expect(parsed.sslmode).toBe("verify-ca");
    expect(parsed.sslrootcert).toBe("/r.pem");
    expect(new URL(parsed.url).search).toBe("");
    expect(parsed.dropped).toEqual(["sslkey_pk8"]);
  });

  test("the ?? repair is anchored to the query delimiter", () => {
    // A blanket replace corrupts a value that legitimately contains `??`.
    const parsed = parsePostgresUrl("postgresql://u:p@h/db?a=x%3F%3Fy&sslmode=require");
    expect(new URL(parsed.url).searchParams.get("a")).toBe("x??y");
    expect(parsed.sslmode).toBe("require");
  });

  test("an unknown sslmode is refused rather than guessed at", () => {
    expect(() => parsePostgresUrl("postgresql://u:p@h/db?sslmode=maybe")).toThrow(/Unsupported sslmode/);
  });
});

describe("buildSslOption", () => {
  test("verify-ca reads all three files and waives the hostname check", () => {
    const { ssl, notes } = buildSslOption(parsePostgresUrl(NAIS_URL), readFake);
    expect(ssl).toMatchObject({ ca: "ROOT", cert: "CERT", key: "KEY", rejectUnauthorized: true });
    // The hostname check MUST be waived: a Cloud SQL certificate names the
    // instance, the URL dials the private IP, and node would otherwise refuse
    // with ERR_TLS_CERT_ALTNAME_INVALID on a chain that is perfectly valid.
    expect(typeof (ssl as { checkServerIdentity?: unknown }).checkServerIdentity).toBe("function");
    expect(notes.join(" ")).toContain("hostname check waived");
  });

  test("verify-full is REFUSED against a bare IP rather than downgraded", () => {
    // The driver performs no identity check without a servername, and sets none
    // for an IP host — so honouring verify-full there is impossible and
    // pretending to would be worse than saying so. See the module comment.
    const parsed = parsePostgresUrl(NAIS_URL.replace("verify-ca", "verify-full"));
    expect(() => buildSslOption(parsed, readFake)).toThrow(/cannot be honoured against the bare IP/);
  });

  test("verify-full against a hostname keeps the runtime's own check", () => {
    const parsed = parsePostgresUrl(
      NAIS_URL.replace("verify-ca", "verify-full").replace("10.11.12.13", "db.internal"),
    );
    const { ssl, notes } = buildSslOption(parsed, readFake);
    expect(ssl).toMatchObject({ rejectUnauthorized: true });
    expect((ssl as { checkServerIdentity?: unknown }).checkServerIdentity).toBeUndefined();
    expect(notes.join(" ")).toContain("hostname verified against db.internal");
  });

  test("a plain URL is left entirely alone — the compose and laptop path", () => {
    const { ssl, notes } = buildSslOption(
      parsePostgresUrl("postgresql://muninn:muninn@127.0.0.1:5435/muninn"),
      readFake,
    );
    expect(ssl).toBeUndefined();
    expect(notes).toEqual([]);
  });

  test("sslmode=disable connects without TLS even if material is present", () => {
    const parsed = parsePostgresUrl(NAIS_URL.replace("verify-ca", "disable"));
    expect(buildSslOption(parsed, readFake).ssl).toBeUndefined();
  });

  test("require and prefer are handed back as themselves, not collapsed", () => {
    // Collapsing onto "require" cost `prefer` its plaintext fallback — libpq's
    // default mode, and a plain local server that had worked stopped working.
    for (const mode of ["require", "prefer"] as const) {
      const parsed = parsePostgresUrl(`postgresql://u:p@h:5432/db?sslmode=${mode}`);
      expect(buildSslOption(parsed, readFake).ssl).toBe(mode);
    }
  });

  test("allow is mapped to prefer, because this driver has no allow", () => {
    // Measured: postgres.js triggers its plaintext fallback for the literal
    // 'prefer' only and treats 'allow' exactly like 'require', so passing
    // `allow` through fails against a plaintext server that libpq connects to.
    const parsed = parsePostgresUrl("postgresql://u:p@h:5432/db?sslmode=allow");
    const { ssl, notes } = buildSslOption(parsed, readFake);
    expect(ssl).toBe("prefer");
    expect(notes.join(" ")).toContain("mapped to prefer");
  });

  test("last-wins holds ACROSS spellings, in document order", () => {
    // Grouping by key spelling first loses the interleaving: this case answered
    // `disable` — a silent plaintext downgrade — when libpq says `require`.
    expect(
      parsePostgresUrl("postgresql://u:p@h/db?SSLMODE=verify-ca&sslmode=disable&SSLMODE=require")
        .sslmode,
    ).toBe("require");
  });

  test("sslnegotiation survives ONLY at the spelling postgres.js reads", () => {
    // It reads the lowercase name and nothing else, so any other casing is a
    // parameter nothing consumes — forwarded, it is another 42704.
    expect(new URL(parsePostgresUrl("postgresql://u:p@h/db?sslnegotiation=direct").url)
      .searchParams.get("sslnegotiation")).toBe("direct");
    const odd = parsePostgresUrl("postgresql://u:p@h/db?SSLNegotiation=direct");
    expect(new URL(odd.url).search).toBe("");
    expect(odd.dropped).toEqual(["sslnegotiation"]);
  });

  test("sslrootcert=system means the platform CA bundle, not a file", () => {
    // libpq 16's sentinel. Reading it as a path is an ENOENT on a file called
    // "system" — a boot failure for any managed Postgres behind a public CA.
    const parsed = parsePostgresUrl(
      "postgresql://u:p@db.example:5432/x?sslmode=verify-full&sslrootcert=system",
    );
    const { ssl, notes } = buildSslOption(parsed, () => {
      throw new Error("must not read anything");
    });
    expect(ssl).toMatchObject({ rejectUnauthorized: true });
    expect((ssl as { ca?: unknown }).ca).toBeUndefined();
    expect(notes.join(" ")).toContain("platform CA bundle");
  });

  test("sslmode=require WITH a client certificate still presents it", () => {
    const parsed = parsePostgresUrl(NAIS_URL.replace("verify-ca", "require"));
    const { ssl } = buildSslOption(parsed, readFake);
    expect(ssl).toMatchObject({ cert: "CERT", key: "KEY", rejectUnauthorized: false });
  });

  test("an unreadable certificate file fails loudly rather than downgrading", () => {
    const parsed = parsePostgresUrl(NAIS_URL);
    expect(() => buildSslOption(parsed, () => { throw new Error("EACCES"); })).toThrow(
      /Cannot read the sslrootcert/,
    );
  });

  test("verify-ca with no CA is refused — it cannot verify anything", () => {
    const parsed = parsePostgresUrl(
      "postgresql://u:p@10.0.0.1:5432/db?sslcert=%2Fc.pem&sslmode=verify-ca",
    );
    expect(() => buildSslOption(parsed, () => "X")).toThrow(/requires a CA certificate/);
  });
});

describe("resolvePostgresConnection", () => {
  test("names the parameters it dropped", () => {
    const { notes } = resolvePostgresConnection(
      "postgresql://u:p@h:5432/db?sslkey_pk8=%2Fk.pk8",
      readFake,
    );
    expect(notes[0]).toContain("sslkey_pk8");
  });
});

describe("URLs that are not postgres URLs", () => {
  // Without a scheme, `user:` parses as the scheme and the password lands in
  // the path — which the migrate log line used to print.
  const SCHEMELESS = "ygg:s3cretpw@10.9.9.9:5432/ygg";

  test("a scheme-less URL is refused without echoing the password", () => {
    let message = "";
    try {
      parsePostgresUrl(SCHEMELESS);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("postgres://");
    expect(message).not.toContain("s3cretpw");
    expect(() => openPostgres(SCHEMELESS)).toThrow(/postgres:\/\//);
  });

  test("an unparseable URL is refused without echoing it", () => {
    // The runtime's own `new URL` error quotes its input.
    let message = "";
    try {
      parsePostgresUrl("not a url s3cretpw");
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("cannot be parsed");
    expect(message).not.toContain("s3cretpw");
  });

  test("both postgres schemes are accepted, and host, port and database come back parsed", () => {
    const p = parsePostgresUrl("postgres://u:pw@db.example:6543/my%20db?sslmode=require");
    expect([p.host, p.port, p.database]).toEqual(["db.example", "6543", "my db"]);
    expect(parsePostgresUrl("postgresql://u:pw@h/db").port).toBe("");
  });

  /** `scripts/migrate.ts --check` with DB_URL set to `dbUrl`, from a cwd with no .env. */
  async function migrateCheck(dbUrl: string) {
    const { mkdtempSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    // A cwd with no .env, so Bun cannot load a DATABASE_URL that wins over DB_URL.
    const cwd = mkdtempSync(join(tmpdir(), "ygg-migrate-"));
    const env: Record<string, string | undefined> = { ...process.env, DB_URL: dbUrl };
    delete env.DATABASE_URL;
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "..", "scripts/migrate.ts"), "--check"],
      { cwd, env, stdout: "pipe", stderr: "pipe" },
    );
    const timer = setTimeout(() => child.kill(), 15_000);
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(timer);
    return { out, err, code };
  }

  test("migrate --check refuses it and never prints the password", async () => {
    const { out, err, code } = await migrateCheck(SCHEMELESS);
    expect(out + err).not.toContain("s3cretpw");
    expect(err).toContain("Cannot use this database URL");
    expect(code).toBe(1);
  }, 20_000);

  // `postgres:` with no `//` parses as an opaque path holding the credentials,
  // and postgres.js then dials its localhost default.
  const NO_SLASHES = ["postgres:ygg:s3cretpw@10.9.9.9:5432/ygg", "postgresql:/ygg:s3cretpw@10.9.9.9:5432/ygg"];

  test("a postgres scheme without // is refused without echoing the password", () => {
    for (const raw of NO_SLASHES) {
      let message = "";
      try {
        parsePostgresUrl(raw);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, raw).toContain("postgres://");
      expect(message, raw).not.toContain("s3cretpw");
    }
  });

  test("the unix-socket form with an empty host is still accepted", () => {
    expect(parsePostgresUrl("postgres:///ygg?host=/var/run/postgresql").database).toBe("ygg");
  });

  test("migrate --check refuses a postgres scheme without // and never prints the password", async () => {
    for (const raw of NO_SLASHES) {
      const { out, err, code } = await migrateCheck(raw);
      expect(out + err, raw).not.toContain("s3cretpw");
      expect(err, raw).toContain("Cannot use this database URL");
      expect(code, raw).toBe(1);
    }
  }, 40_000);

  test("migrate --check never prints a password holding an unencoded / or #", async () => {
    // The `/` or `#` ends the authority early: the URL parser reads `ygg:5432`
    // as host and port and puts the password and the real host in the path or
    // the fragment.
    for (const raw of [
      "postgres://ygg:5432/s3cretpw@127.0.0.1:1/ygg",
      "postgres://ygg:5432#s3cretpw@127.0.0.1:1/ygg",
    ]) {
      const { out, err } = await migrateCheck(raw);
      expect(out + err, raw).not.toContain("s3cretpw");
      // The leading digits of the password must not print as a port either.
      expect(out + err, raw).not.toContain("ygg:5432");
      expect(out, raw).toContain("Database:");
    }
  }, 40_000);
});

describe("openPostgres wiring", () => {
  /**
   * The JOIN, which the two pure functions above cannot pin between them: a
   * `postgres(url, options)` that drops the built `ssl` leaves every other test
   * in this file green while connecting in plaintext. postgres.js exposes its
   * resolved options, so this is checkable without a server.
   */
  test("the built ssl option reaches the client", () => {
    const { sql } = openPostgres(
      "postgresql://u:p@10.0.0.1:5432/db?sslrootcert=%2Fca.pem&sslmode=verify-ca",
      { max: 1 },
      (path) => (path === "/ca.pem" ? "ROOT" : (() => { throw new Error("ENOENT"); })()),
    );
    const ssl = (sql.options as { ssl?: unknown }).ssl;
    expect(ssl).toMatchObject({ ca: "ROOT", rejectUnauthorized: true });
  });

  test("the URL handed to the client carries no ssl parameters", () => {
    // Re-introducing the original bug — passing `raw` through — must fail here.
    const { sql } = openPostgres(NAIS_URL, { max: 1 }, readFake);
    const opts = sql.options as { database?: string; connection?: Record<string, unknown> };
    expect(opts.database).toBe("muninn");
    // `connection` is what postgres.js sends as startup parameters. An `sslcert`
    // in there is the exact 42704 this module exists to remove.
    expect(Object.keys(opts.connection ?? {}).filter((k) => k.startsWith("ssl"))).toEqual([]);
  });

  test("a plain URL still produces a client with no ssl", () => {
    const { sql } = openPostgres("postgresql://muninn:muninn@127.0.0.1:5435/muninn", { max: 1 });
    expect((sql.options as { ssl?: unknown }).ssl).toBe(false);
  });

  test("an empty-named parameter never reaches the startup packet", () => {
    // The belt to the `??` repair's suspenders. NB the input is `?=x`, not
    // `?&`: an EMPTY segment is dropped by URLSearchParams outright, so `?&`
    // never produces the key this line removes and would pin nothing.
    const { sql } = openPostgres("postgresql://u:p@h:5432/db?=x&sslmode=require", { max: 1 });
    expect(Object.keys((sql.options as { connection?: Record<string, unknown> }).connection ?? {}))
      .not.toContain("");
  });
});

describe("call sites", () => {
  /**
   * The pin that keeps this fix from going inert. A new `postgres(` written
   * next year would compile, pass every test, work on a laptop and fail only in
   * the pod — which is the exact failure mode this module was added for.
   *
   * Two rules, because a call alone can be renamed: no file but the module
   * itself may import a VALUE from the driver (an aliased default import, a
   * namespace import, `require("postgres")`, `import("postgres")` with a
   * string literal — `import type` is fine),
   * and no file may call `postgres(`. Tests are walked too: they dial the
   * test database through `openPostgres` like everything else.
   *
   * Walked in JS rather than shelled out to `grep`: the first version of this
   * test ran `grep -rn --include=*.ts …` through Bun's shell, which refused the
   * unquoted glob, and `.nothrow()` turned the refusal into an empty result —
   * i.e. the pin passed for finding nothing, on a tree that had eleven matches.
   */
  const EXEMPT = new Set([
    // The one legitimate construction.
    "src/db/postgres-connection.ts",
  ]);

  // Built from parts so this file's own source does not match it.
  const DRIVER = `["']${"postgres"}["']`;
  const VALUE_IMPORT = new RegExp(
    `\\b(?:import|export)\\s+(?!type\\b)[^;'"]*?\\bfrom\\s*${DRIVER}` +
      `|\\brequire\\s*\\(\\s*${DRIVER}\\s*\\)` +
      `|\\bimport\\s*\\(\\s*${DRIVER}\\s*\\)`,
    "g",
  );
  const CALL = /(^|[^.\w])postgres\(/;

  /** Offending snippets in one file's source; comment lines are skipped. */
  const offendingLines = (source: string): string[] => {
    const code = source
      .split("\n")
      .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
      .join("\n");
    const found = [...code.matchAll(VALUE_IMPORT)].map((m) => m[0].replace(/\s+/g, " "));
    for (const line of code.split("\n")) if (CALL.test(line)) found.push(line.trim());
    return found;
  };

  // Not caught: subpath imports (`postgres/…`), template-literal dynamic
  // imports and `createRequire`.
  test("the scanner catches static, require and string-literal dynamic imports of the driver, and calls", () => {
    const q = '"' + "postgres" + '"';
    expect(offendingLines(`import pg from ${q};\nconst db = pg(url);`)).toHaveLength(1);
    expect(offendingLines(`import * as pg from ${q};`)).toHaveLength(1);
    expect(offendingLines(`import pg, {\n  type Sql,\n} from ${q};`)).toHaveLength(1);
    expect(offendingLines(`const pg = require(${q});`)).toHaveLength(1);
    expect(offendingLines(`const pg = (await import(${q})).default;`)).toHaveLength(1);
    expect(offendingLines(`export { default } from ${q};`)).toHaveLength(1);
    expect(offendingLines(`const db = ${"postgres"}(url);`)).toHaveLength(1);
    expect(offendingLines(`import type postgres from ${q};`)).toEqual([]);
    expect(offendingLines(`import { openPostgres } from "../src/db/postgres-connection.ts";`)).toEqual([]);
  });

  test("nothing constructs a postgres client except openPostgres", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join, relative } = await import("node:path");

    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (entry.name.endsWith(".ts")) out.push(full);
      }
      return out;
    };

    const root = join(import.meta.dir, "..");
    const offenders: string[] = [];
    // `scripts/` holds the operator tools a `kubectl debug` runs inside the pod;
    // `tests/` (helpers included) is walked so the claim covers the whole repo.
    for (const dir of ["src", "scripts", "tests"]) {
      for (const file of walk(join(root, dir))) {
        const rel = relative(root, file);
        if (EXEMPT.has(rel)) continue;
        for (const hit of offendingLines(readFileSync(file, "utf8"))) offenders.push(`${rel}: ${hit}`);
      }
    }

    expect(offenders).toEqual([]);
  });
});

describe("resolveCliDatabaseUrl", () => {
  test("DATABASE_URL wins, DB_URL is the fallback, empty values fall through", () => {
    expect(resolveCliDatabaseUrl({ DATABASE_URL: "a", DB_URL: "b" })).toBe("a");
    expect(resolveCliDatabaseUrl({ DB_URL: "b" })).toBe("b");
    expect(resolveCliDatabaseUrl({ DATABASE_URL: "", DB_URL: "b" })).toBe("b");
    expect(resolveCliDatabaseUrl({ DATABASE_URL: "", DB_URL: "" })).toBeUndefined();
  });
});

describe("generated certificate trio", () => {
  // Real PEM files from openssl, read through the default (filesystem) reader:
  // the path nais takes, where the three paths in DB_URL name a mounted secret.
  const { mkdtempSync, readFileSync, rmSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ygg-tls-"));
  const run = (args: string[]) => {
    const r = Bun.spawnSync(["openssl", ...args], { cwd: dir, stdout: "ignore", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`openssl ${args[0]} failed: ${r.stderr.toString()}`);
  };
  run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "root.pem", "-days", "1", "-subj", "/CN=test-ca"]);
  run(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "client.csr", "-subj", "/CN=yggdrasil"]);
  run(["x509", "-req", "-in", "client.csr", "-CA", "root.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "cert.pem", "-days", "1"]);
  const enc = (f: string) => encodeURIComponent(join(dir, f));
  const url =
    `postgresql://yggdrasil:pw@10.1.2.3:5432/yggdrasil?sslcert=${enc("cert.pem")}` +
    `&sslkey=${enc("key.pem")}&sslrootcert=${enc("root.pem")}&sslmode=verify-ca`;

  test("verify-ca reads the three files from disk into the client's ssl option", () => {
    const { sql, notes } = openPostgres(url, { max: 1 });
    const ssl = (sql.options as { ssl?: Record<string, unknown> }).ssl!;
    expect(ssl.ca).toBe(readFileSync(join(dir, "root.pem"), "utf8"));
    expect(ssl.cert).toBe(readFileSync(join(dir, "cert.pem"), "utf8"));
    expect(ssl.key).toBe(readFileSync(join(dir, "key.pem"), "utf8"));
    expect(String(ssl.ca)).toContain("BEGIN CERTIFICATE");
    expect(String(ssl.key)).toContain("PRIVATE KEY");
    expect(ssl.rejectUnauthorized).toBe(true);
    expect(typeof ssl.checkServerIdentity).toBe("function");
    expect(notes.at(-1)).toContain("verify-ca");
    const connection = (sql.options as { connection?: Record<string, unknown> }).connection ?? {};
    expect(Object.keys(connection).filter((k) => k.startsWith("ssl"))).toEqual([]);
  });

  test("a missing file in the trio fails loudly", () => {
    rmSync(join(dir, "key.pem"));
    expect(() => openPostgres(url, { max: 1 })).toThrow(/sslkey/);
    rmSync(dir, { recursive: true, force: true });
  });
});
