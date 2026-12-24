import { describe, test, expect } from "bun:test";
import { canonical, difference, pollThrough } from "../scripts/stability-poll.ts";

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

describe("canonical", () => {
  const entry = (name: string, overloads: number[]) => ({
    id: crypto.randomUUID(), name, qualified_name: `p.${name}`, kind: "method", file_path: "A.kt", repo_name: "r", depth: 1,
    edge_kind: "calls", resolution: "typed" as "typed" | "chain", via: null as string | null, via_id: null, confidence: 0.7, archetype: "other" as const, overloads,
  });
  const symbol = { name: "f", qualified_name: "p.f", kind: "method", file_path: "S.kt", repo_name: "r", archetype: "other" as const };
  const answer = () => ({
    symbol,
    overloads: [
      { n: 1, kind: "method", file: "r/S.kt", line: 1, signature: "f()", affected: 0 },
      { n: 2, kind: "method", file: "r/S.kt", line: 2, signature: "f(a)", affected: 2 },
      { n: 3, kind: "method", file: "r/S.kt", line: 3, signature: "f(a, b)", affected: 1 },
    ],
    affected_total: 2,
    archetype_counts: { other: 2 },
    affected: [entry("a", [2]), entry("b", [2, 3])],
  });

  test("the same for equal answers with other ids, in another order", () => {
    const other = answer();
    other.affected.reverse();
    expect(canonical(other)).toBe(canonical(answer()));
    expect(canonical(answer())).toStartWith("2 affected by 3 overloads\n");
  });

  const changes: [string, (a: ReturnType<typeof answer>) => void][] = [
    ["an overload with 0 affected is missing", (a) => a.overloads.shift()],
    ["the overloads' order", (a) => a.overloads.reverse()],
    ["an overload's number", (a) => a.overloads[0].n++],
    ["an overload's line", (a) => a.overloads[0].line++],
    ["an overload's file", (a) => (a.overloads[0].file = "r/T.kt")],
    ["an overload's signature", (a) => (a.overloads[0].signature = "f(c)")],
    ["an overload's count", (a) => a.overloads[2].affected++],
    ["the total", (a) => a.affected_total++],
    ["an entry's overloads", (a) => (a.affected[1].overloads = [3])],
    ["an entry's repo", (a) => (a.affected[0].repo_name = "s")],
    ["an entry's file", (a) => (a.affected[0].file_path = "B.kt")],
    ["an entry's qualified name", (a) => (a.affected[0].qualified_name = "q.a")],
    ["an entry's kind", (a) => (a.affected[0].kind = "function")],
    ["an entry's depth", (a) => a.affected[0].depth++],
    ["an entry's edge kind", (a) => (a.affected[0].edge_kind = "imports")],
    ["an entry's resolution", (a) => (a.affected[0].resolution = "chain")],
    ["an entry's via", (a) => (a.affected[0].via = "p.Base.f")],
  ];
  test.each(changes)("another text when this differs: %s", (_, change) => {
    const other = answer();
    change(other);
    expect(canonical(other)).not.toBe(canonical(answer()));
  });
});
