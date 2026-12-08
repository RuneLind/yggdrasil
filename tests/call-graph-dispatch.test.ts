import { describe, test, expect, spyOn, beforeAll } from "bun:test";
import { extractCallGraph, resetMissingExtractorWarnings } from "../src/indexer/call-graph.ts";
import type { SupportedLanguage } from "../src/indexer/parser.ts";

const PYTHON = "python" as SupportedLanguage;
const RUBY = "ruby" as SupportedLanguage;

/**
 * Rank 12: a language declared SupportedLanguage but missing a call extractor used to
 * silently produce an empty call graph (the dispatch was a hardcoded java/kotlin
 * if/else with no else). The table-driven dispatch now returns empty AND logs a warning
 * once per language, so the gap is visible instead of silent.
 *
 * Every SupportedLanguage has an extractor since TypeScript got one, so the path is
 * exercised with names cast to SupportedLanguage. The early return happens before the
 * tree is touched, so a stub tree is fine. The warn-once dedup set is cleared first.
 */
describe("extractCallGraph language dispatch", () => {
  beforeAll(() => resetMissingExtractorWarnings());

  test("language without an extractor → empty graph, warns exactly once", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const stubTree = {} as Parameters<typeof extractCallGraph>[1];
      const extraction = { symbols: [] } as unknown as Parameters<typeof extractCallGraph>[3];

      const r1 = extractCallGraph("x = 1", stubTree, PYTHON, extraction);
      const r2 = extractCallGraph("y = 2", stubTree, PYTHON, extraction);

      expect(r1).toEqual({ calls: [], inheritance: [] });
      expect(r2).toEqual({ calls: [], inheritance: [] });

      const pyWarnings = warn.mock.calls.filter((c) => String(c[0]).includes("'python'"));
      expect(pyWarnings.length).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("a different unsupported language warns separately", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const stubTree = {} as Parameters<typeof extractCallGraph>[1];
      const extraction = { symbols: [] } as unknown as Parameters<typeof extractCallGraph>[3];

      extractCallGraph("x = 1", stubTree, RUBY, extraction);

      const rubyWarnings = warn.mock.calls.filter((c) => String(c[0]).includes("'ruby'"));
      expect(rubyWarnings.length).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });
});
