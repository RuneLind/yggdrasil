import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";
import { childEnv } from "./helpers/child-env.ts";
import { git } from "./helpers/git.ts";

/**
 * A column added while the server runs. PostgreSQL refuses a prepared statement whose
 * result columns changed, and postgres.js then prepares and runs it again: inside a
 * transaction that fails, so no query there may return `*`.
 * In a database of its own, because it alters the schema. Gated on YGGDRASIL_INTEGRATION_TESTS=1.
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const ADMIN_URL = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;

const FILES = {
  "src/main/java/p/Base.java": "package p;\npublic interface Base { int hentFrobnikert(); }\n",
  "src/main/java/p/Svc.java":
    "package p;\npublic class Svc implements Base {\n    public int hentFrobnikert() { return take(1); }\n    int take(int a) { return a; }\n    int take(String a) { return 1; }\n}\n",
  "src/main/java/p/Caller.java":
    "package p;\nclass Caller {\n    private Svc svc;\n    int first() { return svc.hentFrobnikert(); }\n    int second() { return svc.take(\"x\"); }\n}\n",
  "src/main/kotlin/q/K.kt": "package q\nimport p.Svc\nclass K(private val svc: Svc) {\n    fun k() = svc.hentFrobnikert()\n}\nfun top() = K(Svc()).k()\n",
  "web/a.ts": "export function a() { return 1; }\n",
  "web/b.ts": "import { a } from './a';\nexport const b = () => a();\n",
};

describe.skipIf(!RUN)("a schema change while the server runs", () => {
  const db = `ygg_schema_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const url = new URL(ADMIN_URL);
  url.pathname = `/${db}`;
  // One connection: every statement a call sends is already prepared on it.
  const env = childEnv({
    DATABASE_URL: url.toString(), YGGDRASIL_DB_POOL_MAX: "1",
    YGGDRASIL_OFFLINE_MODELS: "1", YGGDRASIL_MODEL_CACHE: join(tmpdir(), "ygg-no-model"),
  });
  let config: { name: string; path: string; exclude: string[] };

  const query = async (at: string, statement: string) => {
    const { sql } = openPostgres(at, { max: 1, onnotice: () => {} });
    return await sql.unsafe(statement).finally(() => sql.end({ timeout: 5 }));
  };
  const run = async (script: string, ...args: string[]) => {
    const child = Bun.spawn([process.execPath, join(ROOT, script), ...args], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code: await child.exited, out, err };
  };

  beforeAll(async () => {
    await query(ADMIN_URL, `CREATE DATABASE ${db}`);
    const migrated = await run("scripts/migrate.ts");
    if (migrated.code !== 0) throw new Error(migrated.err);
    const path = await mkdtemp(join(tmpdir(), "ygg-schema-"));
    config = { name: "itest-schema", path, exclude: [] };
    for (const [rel, text] of Object.entries(FILES)) {
      await mkdir(dirname(join(path, rel)), { recursive: true });
      await writeFile(join(path, rel), text);
    }
    await git(path, "init", "-q", "-b", "main");
    await git(path, "add", "-A");
    await git(path, "commit", "-q", "-m", "c0");
    const indexed = await run("tests/helpers/run-reader.ts", "index", JSON.stringify({ config, options: { skipEmbeddings: true } }));
    if (indexed.code !== 0) throw new Error(indexed.err);
    await writeFile(join(path, "src/main/java/p/Svc.java"), FILES["src/main/java/p/Svc.java"].replace("take(1)", "take(2)")); // for detect_changes
  }, 60_000);
  afterAll(async () => {
    await query(ADMIN_URL, `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    if (config) await rm(config.path, { recursive: true, force: true });
  });

  test("a column added to every table fails no reader and no index run", async () => {
    const { code, out, err } = await run("tests/helpers/schema-change.ts", JSON.stringify(config), join(config.path, "web/a.ts"));
    expect(code, err).toBe(0);
    expect(JSON.parse(out.trimEnd().split("\n").at(-1)!)).toEqual({
      impact: "same",
      symbol_context: "same",
      "symbol_context, short name": "same",
      detect_changes: "same",
      analyze_ticket: "same",
      file_outline: "same",
      index: "same",
      "index, full": "same",
    });
  }, 60_000);

  // Runs last: it breaks the schema.
  test("an index run on a database that lacks a column names the migration command and deletes nothing", async () => {
    const files = async () => (await query(url.toString(), "SELECT id FROM ci_files ORDER BY id")).map((f) => f.id);
    const before = await files();
    await query(url.toString(), "ALTER TABLE ci_repos DROP COLUMN extractor_version");
    const { code, err } = await run("tests/helpers/run-reader.ts", "index", JSON.stringify({ config, options: { skipEmbeddings: true } }));
    expect(code).not.toBe(0);
    expect(err).toMatch(/extractor_version.*bun run db:migrate/);
    expect(await files()).toEqual(before);
    expect(before.length).toBe(Object.keys(FILES).length);
  }, 60_000);
});
