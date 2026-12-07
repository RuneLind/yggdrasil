import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { join } from "node:path";
import type { Subprocess } from "bun";

/**
 * A readiness check that throws gives /api/ready a 503 with the check's short
 * reason; the error (paths, message) goes to the server log, never the response.
 */
describe("/api/ready when a readiness check throws", () => {
  // startServer in a child: it binds YGGDRASIL_PORT and registers SIGTERM.
  const ROOT = join(import.meta.dir, "..");
  const SCRIPT = `const { startServer } = await import(${JSON.stringify(join(ROOT, "src/mcp/server.ts"))});
    startServer({ readinessChecks: [{ reason: "repos not settled", passed: () => { throw new Error("/var/run/secrets/cert.pem: permission denied"); } }] });`;
  let port = 0;
  let child: Subprocess<"ignore", "ignore", "pipe">;

  beforeAll(async () => {
    const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    port = s.port!;
    s.stop(true);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== "DATABASE_URL" && k !== "DB_URL" && !k.startsWith("YGGDRASIL_")) env[k] = v;
    }
    child = Bun.spawn([process.execPath, "-e", SCRIPT], {
      cwd: ROOT,
      // A closed port: nothing here may reach a database.
      env: { ...env, DATABASE_URL: "postgresql://u:p@127.0.0.1:1/none", YGGDRASIL_PORT: String(port) },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/api/live`)).ok) return;
      } catch {}
      await Bun.sleep(100);
    }
    throw new Error("server never answered /api/live");
  }, 20_000);

  afterAll(async () => {
    child?.kill("SIGKILL");
    await child?.exited;
  });

  test("answers 503 with the short reason, the error only in the log", async () => {
    await Bun.sleep(300);
    const res = await fetch(`http://127.0.0.1:${port}/api/ready`);
    const body = await res.text();
    expect(res.status).toBe(503);
    expect(JSON.parse(body)).toEqual({ status: "not ready", reasons: ["repos not settled"] });
    expect(body).not.toContain("/var/run");
    expect(body).not.toContain("permission denied");
    child.kill("SIGKILL");
    await child.exited;
    expect(await new Response(child.stderr).text()).toContain("permission denied");
  });
});
