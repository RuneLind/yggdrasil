import { DEFAULT_DATABASE_URL, openPostgres, resolveCliDatabaseUrl } from "./postgres-connection.ts";

// Built when the module loads, from `DATABASE_URL || DB_URL || default` as the
// environment stands then, so a CLI run in the pod (`bun run embed`) lands on
// nais's DB_URL without going through the entrypoint.
const url = resolveCliDatabaseUrl() ?? DEFAULT_DATABASE_URL;

const opened = openPostgres(url, {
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
