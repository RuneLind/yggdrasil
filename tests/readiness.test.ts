import { describe, test, expect } from "bun:test";
import { sharedDatabaseCheck, type ReadinessClient } from "../src/mcp/readiness.ts";

/**
 * The readiness check's lifecycle, against fake clients: a ping that never
 * settles (a half-open connection), one that answers, one that fails.
 */
type Behaviour = "hang" | "answer" | "fail";

function fakes(behaviours: Behaviour[]) {
  const opened: { behaviour: Behaviour; pings: number; destroyed: boolean }[] = [];
  const open = (): ReadinessClient => {
    const record = { behaviour: behaviours[opened.length] ?? "answer", pings: 0, destroyed: false };
    opened.push(record);
    return {
      ping: () => {
        record.pings++;
        if (record.behaviour === "answer") return Promise.resolve();
        if (record.behaviour === "fail") return Promise.reject(new Error("connection refused"));
        return new Promise(() => {});
      },
      destroy: async () => {
        record.destroyed = true;
      },
    };
  };
  return { open, opened };
}

describe("sharedDatabaseCheck", () => {
  test("a stuck ping times out, its client is destroyed, and the next check answers on a fresh client", async () => {
    const { open, opened } = fakes(["hang", "answer"]);
    const check = sharedDatabaseCheck(open, 50);
    const t0 = Date.now();
    expect(await check()).toBe("database timeout");
    expect(Date.now() - t0).toBeLessThan(500);
    expect(opened[0].destroyed).toBe(true);
    expect(await check()).toBeNull();
    expect(opened.length).toBe(2);
  });

  test("probes that arrive while a check is pending share it", async () => {
    const { open, opened } = fakes(["hang"]);
    const check = sharedDatabaseCheck(open, 50);
    const results = await Promise.all([check(), check(), check()]);
    expect(results).toEqual(["database timeout", "database timeout", "database timeout"]);
    expect(opened.length).toBe(1);
    expect(opened[0].pings).toBe(1);
  });

  test("a healthy client is kept across checks", async () => {
    const { open, opened } = fakes(["answer"]);
    const check = sharedDatabaseCheck(open, 50);
    expect(await check()).toBeNull();
    expect(await check()).toBeNull();
    expect(opened.length).toBe(1);
    expect(opened[0].pings).toBe(2);
  });

  test("a failing ping answers unreachable and the next check opens a fresh client", async () => {
    const { open, opened } = fakes(["fail", "answer"]);
    const check = sharedDatabaseCheck(open, 50);
    expect(await check()).toBe("database unreachable");
    expect(opened[0].destroyed).toBe(true);
    expect(await check()).toBeNull();
    expect(opened.length).toBe(2);
  });
});
