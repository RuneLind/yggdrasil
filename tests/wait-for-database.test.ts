import { describe, test, expect } from "bun:test";
import { waitForDatabase } from "../src/sync/repo-sync.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("waitForDatabase", () => {
  test("a query that never answers is logged every attempt, never piled up, and an answer ends the wait", async () => {
    const logs: string[] = [];
    const answer = deferred();
    let calls = 0;
    const wait = waitForDatabase(
      () => {
        calls++;
        return answer.promise;
      },
      { attemptMs: 50, pauseMs: 10, log: (m) => logs.push(m) },
    );
    await Bun.sleep(180);
    expect(logs.length).toBeGreaterThanOrEqual(2);
    expect(logs[0]).toBe("no answer within 50 ms");
    expect(calls).toBe(1);
    answer.resolve();
    await wait;
  });

  test("a failing query is logged and retried after the pause", async () => {
    const logs: string[] = [];
    let calls = 0;
    await waitForDatabase(
      async () => {
        if (++calls < 3) throw new Error("connection refused");
      },
      { attemptMs: 1_000, pauseMs: 10, log: (m) => logs.push(m) },
    );
    expect(calls).toBe(3);
    expect(logs).toEqual(["connection refused", "connection refused"]);
  });
});
