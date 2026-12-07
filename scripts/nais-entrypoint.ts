// The container's one entrypoint: adopt DB_URL, migrate, check the ledger, serve.
// No Naisjob: an empty Cloud SQL instance gets its whole schema on the first boot.
// Shape follows muninn's nais entrypoint (muninn-nais build/nais-entrypoint.ts).

import { join } from "node:path";

// nais injects DB_URL (`envVarPrefix: DB`). DATABASE_URL wins when both are set,
// and an empty DB_URL is not adopted.
if (!process.env.DATABASE_URL && process.env.DB_URL) {
  process.env.DATABASE_URL = process.env.DB_URL;
  console.log("[entrypoint] DATABASE_URL adopted from DB_URL");
}

// Both steps run as their own process on their own connection, never through
// src/db/connection.ts: migrate, then refuse to serve unless schema_migrations
// records every file in db/migrations/.
const MIGRATE = join(import.meta.dir, "migrate.ts");
for (const args of [[MIGRATE], [MIGRATE, "--check"]]) {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd: join(import.meta.dir, ".."),
    env: process.env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.exitCode !== 0) {
    const label = args.slice(1).join(" ") || "migrate";
    console.error(
      `[entrypoint] ${label} failed (${result.exitCode === null ? `signal ${result.signalCode}` : `exit ${result.exitCode}`}); not starting the server`,
    );
    process.exit(result.exitCode || 1);
  }
}

// Dynamic, after the adoption and the migrations: src/db/connection.ts builds its
// pool when it loads (from DATABASE_URL || DB_URL, so it lands on DB_URL with or
// without the adoption), and a static import would be hoisted above both.
const { startServer } = await import("../src/mcp/server.ts");
startServer();
