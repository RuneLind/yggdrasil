import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DATABASE_URL, openPostgres } from "../src/db/postgres-connection.ts";
import { childEnv } from "./helpers/child-env.ts";

/**
 * How the real server ends on SIGTERM, SIGINT and SIGHUP while its repo sync is in
 * the middle of a clone from a remote that never answers: no git process is left,
 * and the exit code. Then a repeated signal while the shutdown waits for a query.
 * Gated on YGGDRASIL_INTEGRATION_TESTS=1.
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";
const ROOT = join(import.meta.dir, "..");
const ADMIN_URL = process.env.DATABASE_URL || DEFAULT_DATABASE_URL;
const DIRECT = [process.execPath, join(ROOT, "src/mcp/server.ts")];
const BUN_RUN = [process.execPath, "run", "start"];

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

async function until(cond: () => boolean | Promise<boolean>, ms: number, what: () => string) {
  const deadline = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what()}`);
    await Bun.sleep(20);
  }
}

const pgrep = (...args: string[]) => Bun.spawnSync(["pgrep", ...args]).stdout.toString().split("\n").filter(Boolean).map(Number);

describe.skipIf(!RUN)("server shutdown on a signal", () => {
  const db = `ygg_signals_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const admin = async (statement: string) => {
    const { sql } = openPostgres(ADMIN_URL, { max: 1, onnotice: () => {} });
    await sql.unsafe(statement).finally(() => sql.end({ timeout: 5 }));
  };

  beforeAll(async () => {
    await admin(`CREATE DATABASE ${db}`);
    const migrate = Bun.spawnSync([process.execPath, join(ROOT, "scripts/migrate.ts")], {
      cwd: ROOT, env: childEnv({ DATABASE_URL: urlFor(db) }), stdout: "ignore", stderr: "inherit",
    });
    if (migrate.exitCode !== 0) throw new Error("migrate failed");
  }, 60_000);

  afterAll(() => admin(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`));

  /** Start the server as leader of its own process group; `fn` gets it once it listens. */
  async function withServer(
    cmd: string[],
    env: Record<string, string>,
    fn: (s: { signal: (name: NodeJS.Signals) => void; exit: () => Promise<number | string>; group: () => number[]; out: () => string; base: string }) => Promise<void>,
  ) {
    const port = freePort();
    const base = `http://127.0.0.1:${port}`;
    const child = Bun.spawn(cmd, {
      cwd: ROOT,
      env: childEnv({ DATABASE_URL: urlFor(db), YGGDRASIL_PORT: String(port), ...env }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    let out = "";
    const read = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) out += decoder.decode(chunk);
    };
    const drained = Promise.all([read(child.stdout), read(child.stderr)]);
    try {
      await until(async () => (await fetch(`${base}/api/live`).catch(() => null))?.ok === true, 30_000, () => `/api/live\n${out}`);
      await fn({
        base,
        out: () => out,
        signal: (name) => void process.kill(-child.pid, name),
        group: () => pgrep("-g", String(child.pid)),
        exit: async () => {
          const ended = await Promise.race([child.exited.then(() => true), Bun.sleep(12_000).then(() => false)]);
          if (!ended) return "still running";
          await drained;
          return child.exitCode ?? child.signalCode!;
        },
      });
    } finally {
      if (pgrep("-g", String(child.pid)).length > 0) process.kill(-child.pid, "SIGKILL");
      await child.exited;
    }
  }

  test.each([
    ["SIGTERM", "the server", DIRECT, 0],
    ["SIGINT", "the server", DIRECT, 130],
    ["SIGHUP", "the server", DIRECT, 129],
    ["SIGTERM", "bun run start", BUN_RUN, 0],
    ["SIGINT", "bun run start", BUN_RUN, 130],
    ["SIGHUP", "bun run start", BUN_RUN, 129],
  ] as [NodeJS.Signals, string, string[], number][])(
    "%s to the process group of %s in the middle of a clone leaves no git process",
    async (signal, _name, cmd, code) => {
      const id = `ygg-${crypto.randomUUID()}`; // in the command line of every git process of this clone
      const home = await mkdtemp(join(tmpdir(), "ygg-signals-"));
      // Accepts the connection and never writes a byte. YGGDRASIL_REPOS takes only
      // github.com URLs, so git's own config sends the clone here.
      const remote = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      await writeFile(join(home, ".gitconfig"), `[url "http://127.0.0.1:${remote.port}/"]\n\tinsteadOf = https://github.com/\n`);
      const env = {
        HOME: home,
        XDG_CONFIG_HOME: home,
        YGGDRASIL_CLONE_DIR: join(home, "clones"),
        YGGDRASIL_REPOS: JSON.stringify([{ name: "hung", url: `https://github.com/acme/${id}.git`, languages: ["java"] }]),
      };
      try {
        await withServer(cmd, env, async (server) => {
          await until(() => pgrep("-f", `remote-http.*${id}`).length > 0, 15_000, () => `clone in flight\n${server.out()}`);
          server.signal(signal);
          const exit = await server.exit();
          await until(() => pgrep("-f", id).length === 0, 3_000, () => `git to end after ${signal} (exit ${exit})\n${server.out()}`);
          expect(exit).toBe(code);
          expect(server.group()).toEqual([]);
          expect(server.out()).toContain(`[yggdrasil] ${signal}: stopping`);
        });
      } finally {
        for (const pid of pgrep("-f", id)) process.kill(pid, "SIGKILL");
        remote.stop(true);
        await rm(home, { recursive: true, force: true });
      }
    },
    60_000,
  );

  /** The server with a query blocked on a lock, so its shutdown waits the pool's full 5 s. */
  async function withStuckQuery(fn: Parameters<typeof withServer>[2]) {
    const { sql } = openPostgres(urlFor(db), { max: 2, onnotice: () => {} });
    const lock = await sql.reserve();
    try {
      await withServer(DIRECT, {}, async (server) => {
        await until(async () => (await fetch(`${server.base}/api/ready`)).ok, 15_000, () => "ready");
        await lock`BEGIN`;
        await lock`LOCK TABLE ci_repos IN ACCESS EXCLUSIVE MODE`;
        const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
        const post = (body: object, session = {}) =>
          fetch(`${server.base}/mcp`, { method: "POST", headers: { ...headers, ...session }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) });
        const init = await post({ method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
        await init.text();
        post({ method: "tools/call", params: { name: "list_repos", arguments: {} } }, { "mcp-session-id": init.headers.get("mcp-session-id")! })
          .then((r) => r.text())
          .catch(() => {}); // cut by the shutdown
        await until(
          async () => (await sql`SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = ${db} AND NOT l.granted`).length > 0,
          10_000,
          () => "a query waiting on the lock",
        );
        await fn(server);
      });
    } finally {
      await lock`ROLLBACK`;
      lock.release();
      await sql.end({ timeout: 5 });
    }
  }

  test("a second SIGTERM right after the first does not cut the shutdown", async () => {
    await withStuckQuery(async (server) => {
      server.signal("SIGTERM");
      await until(() => server.out().includes("SIGTERM: stopping"), 5_000, () => "shutdown started");
      server.signal("SIGTERM");
      expect(await server.exit()).toBe(0);
    });
  }, 60_000);

  test("a second Ctrl-C after a second ends a shutdown that hangs", async () => {
    await withStuckQuery(async (server) => {
      server.signal("SIGINT");
      await until(() => server.out().includes("SIGINT: stopping"), 5_000, () => "shutdown started");
      await Bun.sleep(1_100); // the server takes an earlier one for a duplicate
      server.signal("SIGINT");
      expect(await server.exit()).toBe(1);
      expect(server.out()).toContain("SIGINT again: exiting without waiting");
    });
  }, 60_000);
});
