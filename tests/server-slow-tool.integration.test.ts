import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";

/**
 * A tool call slower than Bun.serve's default 10 s idleTimeout still gets its
 * result, through the real MCP SDK client against the nais entrypoint. The call
 * is held by an ACCESS EXCLUSIVE lock on ci_repos taken from a second session,
 * released after HOLD_MS.
 *
 * Gated on YGGDRASIL_INTEGRATION_TESTS=1 (creates and drops a database).
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const ADMIN_URL = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;
const HOLD_MS = 13_000;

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

async function admin(stmt: string) {
  const { sql } = openPostgres(ADMIN_URL, { max: 1, onnotice: () => {} });
  try {
    await sql.unsafe(stmt);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

describe.skipIf(!RUN)("a tool call held longer than 10 s", () => {
  const db = `ygg_slow_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const port = freePort();
  let child: Subprocess<"ignore", "pipe", "inherit">;

  beforeAll(async () => {
    await admin(`CREATE DATABASE ${db}`);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== "DATABASE_URL" && k !== "DB_URL" && !k.startsWith("YGGDRASIL_")) env[k] = v;
    }
    child = Bun.spawn([process.execPath, join(ROOT, "scripts/nais-entrypoint.ts")], {
      cwd: ROOT,
      env: { ...env, DATABASE_URL: urlFor(db), YGGDRASIL_PORT: String(port) },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`entrypoint exited ${child.exitCode}`);
      try {
        if ((await fetch(`http://127.0.0.1:${port}/api/live`)).ok) return;
      } catch {}
      await Bun.sleep(200);
    }
    throw new Error("entrypoint never answered /api/live");
  }, 70_000);

  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child?.exited;
    await admin(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  });

  test("list_repos blocked by a lock for 13 s returns its result", async () => {
    const client = new Client({ name: "slow-tool-test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    const { sql: locker } = openPostgres(urlFor(db), { max: 1, onnotice: () => {} });
    try {
      let locked!: () => void;
      const lockTaken = new Promise<void>((r) => (locked = r));
      const holding = locker.begin(async (tx) => {
        await tx`LOCK TABLE ci_repos IN ACCESS EXCLUSIVE MODE`;
        locked();
        await Bun.sleep(HOLD_MS);
      });
      await lockTaken;

      const t0 = Date.now();
      const result = await client.callTool({ name: "list_repos", arguments: {} });
      const elapsed = Date.now() - t0;
      await holding;

      // The call really waited on the lock past Bun's default 10 s idle cut.
      expect(elapsed).toBeGreaterThan(10_500);
      const content = result.content as { type: string; text: string }[];
      expect(JSON.parse(content[0]!.text)).toEqual([]);
    } finally {
      await client.close();
      await locker.end({ timeout: 5 });
    }
  }, 40_000);
});
