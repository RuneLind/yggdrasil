import { describe, test, expect, afterAll } from "bun:test";
import { join } from "node:path";

/**
 * Two boundaries between the server and its database, each run in a child
 * process because src/db/connection.ts builds its pool when it loads:
 *
 * - the pool's URL follows `DATABASE_URL || DB_URL || default`;
 * - /api/ready answers 503 within its bound when the database accepts TCP but
 *   never answers, and does not open a connection per probe.
 *
 * Neither needs a real Postgres.
 */
const ROOT = join(import.meta.dir, "..");

function baseEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "DATABASE_URL" && k !== "DB_URL" && !k.startsWith("YGGDRASIL_")) env[k] = v;
  }
  return { ...env, ...extra };
}

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

describe("src/db/connection.ts pool URL", () => {
  const PRINT = `const { sql } = await import(${JSON.stringify(join(ROOT, "src/db/connection.ts"))});
    console.log(JSON.stringify({ host: sql.options.host, port: sql.options.port, database: sql.options.database }));
    await sql.end();`;

  async function poolTarget(env: Record<string, string>) {
    const p = Bun.spawn([process.execPath, "-e", PRINT], { cwd: ROOT, env: baseEnv(env), stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(code, err).toBe(0);
    return JSON.parse(out.trim().split("\n").at(-1)!);
  }

  test("with only DB_URL set, the pool is on DB_URL", async () => {
    const t = await poolTarget({ DB_URL: "postgresql://u:p@db-url-host.invalid:6543/from_db_url" });
    expect(t).toEqual({ host: ["db-url-host.invalid"], port: [6543], database: "from_db_url" });
  });

  test("DATABASE_URL wins over DB_URL", async () => {
    const t = await poolTarget({
      DATABASE_URL: "postgresql://u:p@database-url-host.invalid:7654/from_database_url",
      DB_URL: "postgresql://u:p@db-url-host.invalid:6543/from_db_url",
    });
    expect(t).toEqual({ host: ["database-url-host.invalid"], port: [7654], database: "from_database_url" });
  });
});

describe("/api/ready against a database that never answers", () => {
  // Accepts TCP and stays silent, as a paused database does.
  const accepted: unknown[] = [];
  const silent = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(sock) {
        accepted.push(sock);
      },
      data() {},
    },
  });
  const port = freePort();
  const server = Bun.spawn([process.execPath, join(ROOT, "src/mcp/server.ts")], {
    cwd: ROOT,
    env: baseEnv({
      DATABASE_URL: `postgresql://u:p@127.0.0.1:${silent.port}/silent`,
      YGGDRASIL_PORT: String(port),
    }),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });

  afterAll(async () => {
    server.kill("SIGKILL");
    await server.exited;
    silent.stop(true);
  });

  test("answers 503 database timeout within 3 s, holding one connection across probes", async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/api/live`)).ok) break;
      } catch {}
      await Bun.sleep(100);
    }

    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      const res = await fetch(`http://127.0.0.1:${port}/api/ready`);
      const elapsed = Date.now() - t0;
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: "not ready", reasons: ["database timeout"] });
      expect(elapsed).toBeLessThan(3_000);
    }
    // Three probes against a stuck database open one connection, not three.
    expect(accepted.length).toBe(1);
  }, 30_000);
});
