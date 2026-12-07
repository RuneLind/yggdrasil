import { DEFAULT_DATABASE_URL, openPostgres } from "./postgres-connection.ts";

// Built when the module loads, from DATABASE_URL as it stands then. The nais
// entrypoint adopts DB_URL into DATABASE_URL first and only then imports the
// server dynamically, so this pool lands on the pod's database.
const opened = openPostgres(process.env.DATABASE_URL || DEFAULT_DATABASE_URL, {
  max: 10,
  idle_timeout: 20,
  connect_timeout: 10,
});

export const sql = opened.sql;

/** How the pool's TLS was set up, for the server's `Database TLS:` boot line. */
export const dbTlsNotes: readonly string[] = opened.notes;

export async function closeDb() {
  await sql.end();
}
