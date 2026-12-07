import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";

/**
 * scripts/nais-entrypoint.ts end to end, against a freshly created database.
 *
 * DB_URL points at the fresh database and DATABASE_URL is removed from the
 * child's environment, so the server's pool reaches it only through DB_URL (the
 * entrypoint's adoption, or connection.ts's own `DATABASE_URL || DB_URL`).
 * `list_repos` coming back empty proves the pool is there: the laptop default
 * (127.0.0.1:5435/muninn) holds indexed repos, and the migrations run in a child
 * of their own, so only a server-side check catches a pool on the wrong database.
 *
 * Gated on YGGDRASIL_INTEGRATION_TESTS=1 (needs the local Postgres, and creates
 * and drops databases on it).
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const ADMIN_URL = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;

function urlFor(db: string): string {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${db}`;
  return u.toString();
}

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

function childEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "DATABASE_URL" && k !== "DB_URL" && !k.startsWith("YGGDRASIL_")) env[k] = v;
  }
  return { ...env, ...extra };
}

async function withDb<T>(url: string, fn: (sql: ReturnType<typeof openPostgres>["sql"]) => Promise<T>): Promise<T> {
  const { sql } = openPostgres(url, { max: 1, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

const createDb = (db: string) => withDb(ADMIN_URL, (sql) => sql.unsafe(`CREATE DATABASE ${db}`));
const dropDb = (db: string) => withDb(ADMIN_URL, (sql) => sql.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`));

/** One MCP POST; parses a JSON or single-event SSE reply. */
async function mcpPost(base: string, body: unknown, sessionId?: string) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data:"));
  const json = data ? JSON.parse(data.slice(5)) : text ? JSON.parse(text) : null;
  return { status: res.status, sessionId: res.headers.get("mcp-session-id"), json };
}

describe.skipIf(!RUN)("scripts/nais-entrypoint.ts on a fresh database", () => {
  const db = `ygg_entry_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  let child: Subprocess<"ignore", "pipe", "inherit">;
  let stdout = "";

  beforeAll(async () => {
    await createDb(db);
    child = Bun.spawn([process.execPath, join(ROOT, "scripts/nais-entrypoint.ts")], {
      cwd: ROOT,
      env: childEnv({ DB_URL: urlFor(db), YGGDRASIL_PORT: String(port) }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) stdout += decoder.decode(chunk);
    })();
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`entrypoint exited ${child.exitCode}:\n${stdout}`);
      try {
        if ((await fetch(`${base}/api/live`)).ok) return;
      } catch {}
      await Bun.sleep(200);
    }
    throw new Error(`entrypoint never answered /api/live:\n${stdout}`);
  }, 70_000);

  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child?.exited;
    await dropDb(db);
  });

  test("adopts DB_URL and migrates the fresh database before serving", async () => {
    expect(stdout).toContain("DATABASE_URL adopted from DB_URL");
    expect(stdout).toContain("Applying migration: 001_initial_schema.sql");
    expect(stdout).toContain("schema_migrations records all");
    const { tables, versions } = await withDb(urlFor(db), async (sql) => ({
      tables: (await sql<{ t: string }[]>`
        SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1
      `).map((r) => r.t),
      versions: (await sql<{ version: string }[]>`SELECT version FROM schema_migrations`).length,
    }));
    expect(tables).toContain("schema_migrations");
    for (const t of ["ci_repos", "ci_files", "ci_symbols", "ci_edges", "ci_call_sites"]) expect(tables).toContain(t);
    expect(versions).toBeGreaterThanOrEqual(10);
  });

  test("liveness answers 200 and readiness latches to 200 once the boot check answers", async () => {
    expect((await fetch(`${base}/api/live`)).status).toBe(200);
    let ready = await fetch(`${base}/api/ready`);
    const deadline = Date.now() + 5_000;
    while (ready.status !== 200 && Date.now() < deadline) {
      await Bun.sleep(100);
      ready = await fetch(`${base}/api/ready`);
    }
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });
  });

  test("an unknown mcp-session-id gets 404", async () => {
    const r = await mcpPost(base, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "no-such-session");
    expect(r.status).toBe(404);
  });

  let sessionId = "";
  test("the server's pool is on the fresh database: list_repos is empty", async () => {
    const init = await mcpPost(base, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    });
    expect(init.status).toBe(200);
    sessionId = init.sessionId!;
    expect(sessionId).toBeTruthy();
    await mcpPost(base, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId);
    const call = await mcpPost(
      base,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_repos", arguments: {} } },
      sessionId,
    );
    expect(call.status).toBe(200);
    expect(JSON.parse(call.json.result.content[0].text)).toEqual([]);
  });

  test("SIGTERM with an open MCP GET stream exits 0 through the handler", async () => {
    expect(sessionId).toBeTruthy();
    // A raw socket, not fetch: Bun's server holds the blank line that ends the
    // headers until the stream's first event, so `await fetch()` would not
    // resolve on an idle stream. The status line arrives at once.
    let received = "";
    let closed!: Promise<void>;
    await new Promise<void>((opened, failed) => {
      closed = new Promise<void>((onClose) => {
        Bun.connect({
          hostname: "127.0.0.1",
          port,
          socket: {
            open(sock) {
              sock.write(
                `GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAccept: text/event-stream\r\n` +
                  `mcp-session-id: ${sessionId}\r\n\r\n`,
              );
            },
            data(_sock, chunk) {
              received += chunk.toString();
              if (received.startsWith("HTTP/1.1 200")) opened();
            },
            close() {
              onClose();
            },
            error(_sock, e) {
              failed(e);
            },
          },
        }).catch(failed);
      });
    });
    expect(received).toContain("text/event-stream");

    const t0 = Date.now();
    child.kill("SIGTERM");
    await child.exited;
    await closed;
    // A child killed by SIGTERM's default action reports signalCode "SIGTERM" and
    // exitCode null; only the handler's process.exit(0) gives this pair.
    expect(child.signalCode).toBeNull();
    expect(child.exitCode).toBe(0);
    expect(Date.now() - t0).toBeLessThan(5_000);
  }, 15_000);
});

describe.skipIf(!RUN)("scripts/migrate.ts advisory lock", () => {
  test("two runners started together on a fresh database both succeed", async () => {
    const db = `ygg_lock_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await createDb(db);
    try {
      const spawn = () =>
        Bun.spawn([process.execPath, join(ROOT, "scripts/migrate.ts")], {
          cwd: ROOT,
          env: childEnv({ DATABASE_URL: urlFor(db) }),
          stdout: "pipe",
          stderr: "pipe",
        });
      const runs = [spawn(), spawn()];
      const results = await Promise.all(
        runs.map(async (p) => ({
          code: await p.exited,
          out: (await new Response(p.stdout).text()) + (await new Response(p.stderr).text()),
        })),
      );
      for (const r of results) expect(r.code, r.out).toBe(0);
      // One applied the list; the other waited on the lock and found nothing pending.
      expect(results.filter((r) => r.out.includes(`Applied ${readdirSync(join(ROOT, "db/migrations")).filter((f) => f.endsWith(".sql")).length} migration(s).`)).length).toBe(1);
      expect(results.filter((r) => r.out.includes("No pending migrations.")).length).toBe(1);
    } finally {
      await dropDb(db);
    }
  }, 60_000);
});
