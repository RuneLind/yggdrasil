import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { join } from "node:path";
import type { Socket, Subprocess, TCPSocketListener } from "bun";
import { DEFAULT_DATABASE_URL } from "../src/db/postgres-connection.ts";

/**
 * /api/ready stays 200 through a database outage after boot, and its probes
 * open no database connection. A TCP proxy in front of the local Postgres plays
 * the outage: once the server is ready, every open connection is closed and
 * every new one is accepted and left silent.
 *
 * Gated on YGGDRASIL_INTEGRATION_TESTS=1 (needs the local Postgres).
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const TARGET = new URL(process.env.DATABASE_URL || DEFAULT_DATABASE_URL);

type Link = { client?: Socket<Link>; upstream?: Socket<undefined>; pending: Uint8Array[]; dead: boolean };

describe.skipIf(!RUN)("/api/ready through a database outage after boot", () => {
  const links: Link[] = [];
  let outage = false;
  let connectsDuringOutage = 0;
  let proxy: TCPSocketListener<Link>;
  let server: Subprocess<"ignore", "ignore", "ignore">;
  let port = 0;

  beforeAll(() => {
    proxy = Bun.listen<Link>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(client) {
          const link: Link = { client, pending: [], dead: outage };
          client.data = link;
          links.push(link);
          if (outage) {
            connectsDuringOutage++;
            return;
          }
          Bun.connect({
            hostname: TARGET.hostname,
            port: Number(TARGET.port || 5432),
            socket: {
              open(up) {
                link.upstream = up;
                for (const chunk of link.pending) up.write(chunk);
                link.pending = [];
              },
              data(_up, chunk) {
                if (!link.dead) client.write(chunk);
              },
              close() {
                if (!link.dead) client.end();
              },
            },
          });
        },
        data(client, chunk) {
          const link = client.data;
          if (link.dead) return;
          if (link.upstream) link.upstream.write(chunk);
          else link.pending.push(new Uint8Array(chunk));
        },
        close(client) {
          if (!client.data.dead) client.data.upstream?.end();
        },
      },
    });
    const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    port = s.port!;
    s.stop(true);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== "DATABASE_URL" && k !== "DB_URL" && !k.startsWith("YGGDRASIL_")) env[k] = v;
    }
    const proxied = new URL(TARGET);
    proxied.hostname = "127.0.0.1";
    proxied.port = String(proxy.port);
    server = Bun.spawn([process.execPath, join(ROOT, "src/mcp/server.ts")], {
      cwd: ROOT,
      env: { ...env, DATABASE_URL: proxied.toString(), YGGDRASIL_PORT: String(port) },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
  });

  afterAll(async () => {
    server?.kill("SIGKILL");
    await server?.exited;
    proxy?.stop(true);
  });

  test("stays 200 with no new database connection", async () => {
    const deadline = Date.now() + 15_000;
    let status = 0;
    while (Date.now() < deadline) {
      try {
        status = (await fetch(`http://127.0.0.1:${port}/api/ready`)).status;
        if (status === 200) break;
      } catch {}
      await Bun.sleep(100);
    }
    expect(status).toBe(200);

    outage = true;
    for (const link of links) {
      link.dead = true;
      link.client?.end();
      link.upstream?.end();
    }

    for (let i = 0; i < 10; i++) {
      const t0 = Date.now();
      const res = await fetch(`http://127.0.0.1:${port}/api/ready`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ready" });
      expect(Date.now() - t0).toBeLessThan(500);
      expect((await fetch(`http://127.0.0.1:${port}/api/live`)).status).toBe(200);
      await Bun.sleep(500);
    }
    expect(connectsDuringOutage).toBe(0);
  }, 30_000);
});
