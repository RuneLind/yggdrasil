import { describe, test, expect } from "bun:test";
import { difference, pollThrough } from "../scripts/stability-poll.ts";

/** A run that ends when told to, and an `ask` that gives `answers` in turn, then the last one for good. */
function scripted(answers: string[], endRunAt: number) {
  let end!: () => void;
  const ended = new Promise<void>((r) => (end = r));
  let asked = 0;
  return {
    run: () => ended,
    ask: async () => {
      const i = asked++;
      if (i === endRunAt) end();
      return answers[Math.min(i, answers.length - 1)];
    },
  };
}

describe("pollThrough", () => {
  test("an answer that is neither the old nor the new one is wrong", async () => {
    const { ask, run } = scripted(["old", "old", "half", "half", "new", "new"], 5);
    const r = await pollThrough(ask, run, 0);
    expect(r).toMatchObject({ before: "old", after: "new", wrong: [{ answer: "half", count: 2 }] });
  });

  test("a run that changes the answer has no wrong answer when each is the old or the new one", async () => {
    const { ask, run } = scripted(["old", "old", "new", "new"], 3);
    expect(await pollThrough(ask, run, 0)).toMatchObject({ before: "old", after: "new", wrong: [] });
  });

  test("a run that ends before any answer comes back is an error", async () => {
    let end!: () => void;
    const ended = new Promise<void>((r) => (end = r));
    let asked = 0;
    const ask = async () => {
      if (asked++ === 1) {
        end();
        await Bun.sleep(1); // the run's end is seen before this answer
      }
      return "same";
    };
    expect(pollThrough(ask, () => ended, 0)).rejects.toThrow("no answer came back");
  });

  test("a failed run is an error", async () => {
    expect(pollThrough(async () => "same", () => Promise.reject(new Error("exit 1")), 0)).rejects.toThrow("exit 1");
  });
});

test("difference lists the lines only one side has, a repeated line as often as it occurs", () => {
  expect(difference("a\nb\nb", "b\nc")).toEqual(["- a", "- b", "+ c"]);
  expect(difference("a\nb", "b\na")).toEqual([]);
});
