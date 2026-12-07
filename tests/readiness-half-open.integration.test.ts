import { describe, test, expect, afterAll } from "bun:test";
import { join } from "node:path";
import type { Socket } from "bun";
import { DEFAULT_DATABASE_URL } from "../src/db/postgres-connection.ts";

/**
 * /api/ready after the connection it checks on goes half-open (a Cloud SQL
 * failover, a dropped conntrack entry): the socket stays open but no byte
 * crosses it, while new connections work. A TCP proxy in front of the local
 * Postgres plays the network: after the first 200 it drops every byte on the
 * connections already open and keeps forwarding new ones. Readiness must come
 * back to 200 within a few probes rather than wait on the dead socket.
 *
 * Gated on YGGDRASIL_INTEGRATION_TESTS=1 (needs the local Postgres).
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const TARGET = new URL(process.env.DATABASE_URL || DEFAULT_DATABASE_URL);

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

type Link = { upstream?: Socket<undefined>; pending: Uint8Array[]; dead: boolean; closed: boolean };

describe.skipIf(!RUN)("/api/ready after its connection goes half-open", () => {
  const links: Link[] = [];
  const proxy = Bun.listen<Link>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        const link: Link = { pending: [], dead: false, closed: false };
        client.data = link;
        links.push(link);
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
        client.data.closed = true;
        if (!client.data.dead) client.data.upstream?.end();
      },
    },
  });

  const port = freePort();
  const proxied = new URL(TARGET);
  proxied.hostname = "127.0.0.1";
  proxied.port = String(proxy.port);
  const server = Bun.spawn([process.execPath, join(ROOT, "src/mcp/server.ts")], {
    cwd: ROOT,
    env: childEnv({ DATABASE_URL: proxied.toString(), YGGDRASIL_PORT: String(port) }),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });

  afterAll(async () => {
    server.kill("SIGKILL");
    await server.exited;
    proxy.stop(true);
  });

  test("readiness answers 200 again within a few probes on a fresh connection", async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/api/live`)).ok) break;
      } catch {}
      await Bun.sleep(100);
    }
    expect((await fetch(`http://127.0.0.1:${port}/api/ready`)).status).toBe(200);
    const before = links.length;

    // Every connection open now goes half-open; new ones still forward.
    for (const link of links) link.dead = true;

    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/api/ready`);
      statuses.push(res.status);
      if (res.status === 200) break;
    }
    expect(statuses.at(-1)).toBe(200);
    expect(links.length).toBeGreaterThan(before);
    // The server closed the connection it gave up on rather than leave it open.
    await Bun.sleep(200);
    expect(links.slice(0, before).map((l) => l.closed)).toEqual(links.slice(0, before).map(() => true));
  }, 40_000);
});
