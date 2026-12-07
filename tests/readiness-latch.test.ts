import { describe, test, expect } from "bun:test";
import { latchedReadiness, readinessResponse, type ReadinessCheck } from "../src/mcp/server.ts";

/**
 * /api/ready latches: each check is retried until it first passes, then never
 * called again. Fake checks here; tests/readiness-throw.test.ts covers the HTTP
 * answer to a throwing check, tests/readiness-outage.integration.test.ts a
 * database outage after boot.
 */
const FAST = { attemptTimeoutMs: 50, pauseMs: 10 };

function scripted(reason: string, outcomes: ("pass" | "fail" | "throw" | "reject" | "hang")[]) {
  let calls = 0;
  const check: ReadinessCheck = {
    reason,
    passed: () => {
      const o = outcomes[Math.min(calls++, outcomes.length - 1)];
      if (o === "throw") throw new Error("/var/run/secrets/cert.pem: permission denied");
      if (o === "reject") return Promise.reject(new Error("/var/run/secrets/cert.pem: permission denied"));
      if (o === "hang") return new Promise<boolean>(() => {});
      return Promise.resolve(o === "pass");
    },
  };
  return { check, calls: () => calls };
}

async function until(cond: () => boolean, ms = 2_000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not met");
    await Bun.sleep(5);
  }
}

describe("latchedReadiness", () => {
  test("says starting before the first attempt ends, then the check's reason", async () => {
    const db = scripted("database unreachable", ["hang"]);
    const r = latchedReadiness([db.check], FAST);
    expect(r.reasons()).toEqual(["starting"]);
    r.start();
    expect(r.reasons()).toEqual(["starting"]);
    await until(() => r.reasons()[0] !== "starting");
    expect(r.reasons()).toEqual(["database unreachable"]);
    r.stop();
  });

  test("once every check passed it stays ready and calls no check again", async () => {
    const db = scripted("database unreachable", ["fail", "pass", "fail"]);
    const r = latchedReadiness([db.check], FAST);
    r.start();
    await until(() => r.reasons().length === 0);
    expect(db.calls()).toBe(2);
    await Bun.sleep(200);
    expect(r.reasons()).toEqual([]);
    expect(db.calls()).toBe(2);
  });

  test("a check that throws synchronously or rejects counts as not yet, with its short reason", async () => {
    for (const how of ["throw", "reject"] as const) {
      const bad = scripted("repos not settled", [how]);
      const r = latchedReadiness([bad.check], FAST);
      r.start();
      await until(() => bad.calls() >= 2);
      expect(r.reasons()).toEqual(["repos not settled"]);
      r.stop();
    }
  });

  test("a hanging check holds one call, not one per attempt", async () => {
    const db = scripted("database unreachable", ["hang"]);
    const r = latchedReadiness([db.check], FAST);
    r.start();
    await Bun.sleep(300);
    expect(db.calls()).toBe(1);
    expect(r.reasons()).toEqual(["database unreachable"]);
    r.stop();
  });

  test("an extra check is consulted until it passes, then never again", async () => {
    const db = scripted("database unreachable", ["pass"]);
    const repos = scripted("repos not settled", ["fail", "fail", "fail", "pass", "fail"]);
    const r = latchedReadiness([db.check, repos.check], FAST);
    r.start();
    await until(() => r.reasons()[0] === "repos not settled");
    expect(r.reasons()).toEqual(["repos not settled"]);
    expect(db.calls()).toBe(1);
    await until(() => r.reasons().length === 0);
    expect(repos.calls()).toBe(4);
    await Bun.sleep(200);
    expect(repos.calls()).toBe(4);
    expect(db.calls()).toBe(1);
    expect(r.reasons()).toEqual([]);
  });

  test("readinessResponse: 503 with reasons, then 200", async () => {
    const res = readinessResponse({ start() {}, stop() {}, reasons: () => ["starting"] });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "not ready", reasons: ["starting"] });
    const ok = readinessResponse({ start() {}, stop() {}, reasons: () => [] });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: "ready" });
  });
});
