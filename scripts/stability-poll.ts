/** The polling and comparing of check-index-stability.ts, on answers as text. Import-safe. */
import type { ImpactResult, JoinedImpactResult } from "../src/search/impact.ts";

/**
 * An answer as the comparison sees it: its size, its overloads in order, and its entries, each
 * as often as it occurs. Without database ids, since every re-extract makes new ones.
 */
export function canonical(answer: ImpactResult | JoinedImpactResult): string {
  const overloads = "overloads" in answer
    ? answer.overloads.map((o) => `overload ${JSON.stringify([o.n, o.file, o.line, o.signature, o.affected])}`)
    : [];
  const entries = answer.affected.map((a) =>
    JSON.stringify([
      a.repo_name, a.file_path, a.qualified_name, a.kind, a.depth, a.edge_kind, a.resolution, a.via,
      ...("overloads" in a ? [a.overloads] : []),
    ]),
  );
  return [sizeOf(answer), ...overloads, ...entries.sort()].join("\n");
}

/** The first line of `canonical`. */
export function sizeOf(answer: ImpactResult | JoinedImpactResult): string {
  return "overloads" in answer
    ? `${answer.affected_total} affected by ${answer.overloads.length} overloads`
    : `${answer.affected.length} affected`;
}

export interface PollResult {
  before: string;
  after: string;
  answers: number;
  tookMs: number;
  /** The answers that were neither `before` nor `after`. */
  wrong: { answer: string; count: number; firstMs: number; lastMs: number }[];
}

/**
 * Ask before `run`, again and again while it runs, and after it. Throws when no answer
 * came back before the run ended: such a run has shown nothing.
 */
export async function pollThrough(ask: () => Promise<string>, run: () => Promise<void>, pauseMs = 20): Promise<PollResult> {
  const before = await ask();
  const seen = new Map<string, { count: number; firstMs: number; lastMs: number }>();
  let answers = 0;
  let during = 0;
  let running = true;
  const start = performance.now();
  const ended = run().finally(() => (running = false));
  ended.catch(() => {}); // awaited below, after the last poll
  while (running) {
    const answer = await ask();
    const at = Math.round(performance.now() - start);
    const s = seen.get(answer) ?? { count: 0, firstMs: at, lastMs: at };
    seen.set(answer, { ...s, count: s.count + 1, lastMs: at });
    answers++;
    if (running) during++;
    await Bun.sleep(pauseMs);
  }
  await ended;
  const tookMs = Math.round(performance.now() - start);
  if (during === 0) throw new Error("no answer came back while the index run was going: nothing was checked");
  const after = await ask();
  const wrong = [...seen].filter(([answer]) => answer !== before && answer !== after).map(([answer, s]) => ({ answer, ...s }));
  return { before, after, answers, tookMs, wrong };
}

/** The lines only `before` has, as `- line`, then those only `after` has, as `+ line`; a repeated line counts each time. */
export function difference(before: string, after: string): string[] {
  const only = (a: string, b: string) => {
    const left = b.split("\n");
    return a.split("\n").filter((line) => {
      const i = left.indexOf(line);
      if (i >= 0) left.splice(i, 1);
      return i < 0;
    });
  };
  return [...only(before, after).map((l) => `- ${l}`), ...only(after, before).map((l) => `+ ${l}`)];
}
