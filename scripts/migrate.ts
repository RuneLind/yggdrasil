/**
 * Migration runner: applies pending `db/migrations/*.sql` in order.
 *
 *   bun run db:migrate                  # apply pending migrations
 *   bun scripts/migrate.ts --check      # exit 1 unless the ledger records every file
 *
 * The URL is `DATABASE_URL || DB_URL || the laptop default`. The runner opens its
 * own single connection through `openPostgres` (never `src/db/connection.ts`) and
 * holds a session advisory lock across the whole pending list, as muninn's
 * `db/migrate.ts` does: two pods rolling out together must not both apply the
 * same list. Each migration and its ledger row commit in one transaction.
 */
import type postgres from "postgres";
import { join } from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import {
  DEFAULT_DATABASE_URL,
  openPostgres,
  parsePostgresUrl,
  resolveCliDatabaseUrl,
  tlsLogLine,
} from "../src/db/postgres-connection.ts";

const MIGRATIONS_DIR = join(import.meta.dir, "../db/migrations");

/** ASCII `yggd` (0x79676764), recognisable in `pg_locks`. */
export const MIGRATION_LOCK_KEY = 0x79676764;

/** Every migration file's version (file name without `.sql`), sorted. */
export function migrationVersions(dir = MIGRATIONS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => f.replace(/\.sql$/, ""));
}

async function ensureMigrationsTable(sql: postgres.Sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
}

async function appliedVersions(sql: postgres.Sql): Promise<Set<string>> {
  const rows = await sql<{ version: string }[]>`SELECT version FROM schema_migrations`;
  return new Set(rows.map((r) => r.version));
}

export async function migrate(sql: postgres.Sql) {
  // Taken before the ledger is read, so the pending list is computed under the
  // lock. Blocking: a second runner waits, then finds nothing pending.
  // `sql.end()` releases it.
  await sql`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`;
  await ensureMigrationsTable(sql);
  const applied = await appliedVersions(sql);

  let count = 0;
  for (const version of migrationVersions()) {
    if (applied.has(version)) continue;
    const file = `${version}.sql`;
    console.log(`Applying migration: ${file}`);
    const content = readFileSync(join(MIGRATIONS_DIR, file), "utf-8");
    await sql.begin(async (tx) => {
      await tx.unsafe(content);
      await tx`INSERT INTO schema_migrations (version, name) VALUES (${version}, ${file})`;
    });
    count++;
  }
  console.log(count === 0 ? "No pending migrations." : `Applied ${count} migration(s).`);
}

/** Versions in `db/migrations/` the ledger does not record (empty = complete). */
export async function missingFromLedger(sql: postgres.Sql): Promise<string[]> {
  const [{ exists }] = await sql<{ exists: boolean }[]>`
    SELECT to_regclass('schema_migrations') IS NOT NULL AS exists
  `;
  const applied = exists ? await appliedVersions(sql) : new Set<string>();
  return migrationVersions().filter((v) => !applied.has(v));
}

if (import.meta.main) {
  const url = resolveCliDatabaseUrl() ?? DEFAULT_DATABASE_URL;
  const check = process.argv.includes("--check");

  let sql: postgres.Sql;
  try {
    // Host and database only, never credentials.
    const target = new URL(parsePostgresUrl(url).url);
    console.log(`Database: ${target.hostname}:${target.port || "5432"}${target.pathname}`);
    const opened = openPostgres(url, { max: 1, onnotice: () => {} });
    console.log(tlsLogLine(opened.notes));
    sql = opened.sql;
  } catch (e) {
    console.error(`Cannot use this database URL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }

  try {
    if (check) {
      const missing = await missingFromLedger(sql);
      if (missing.length > 0) {
        console.error(`schema_migrations is missing ${missing.length} migration(s): ${missing.join(", ")}`);
        process.exitCode = 1;
      } else {
        console.log(`schema_migrations records all ${migrationVersions().length} migration(s).`);
      }
    } else {
      await migrate(sql);
    }
  } catch (e) {
    console.error(check ? "Ledger check failed:" : "Migration failed:", e);
    process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}
