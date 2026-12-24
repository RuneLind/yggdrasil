import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { createFixtureRepo, type FixtureRepo } from "./helpers/fixture-repo.ts";
import { sql } from "../src/db/connection.ts";
import { impactTool, symbolContextTool } from "../src/mcp/server.ts";
import { ImpactTracer } from "../src/tracing/trace.ts";

/**
 * impact and symbol_context on a name that several symbols share: one answer for all the
 * overloads in a repo, candidates when several names or repos match, one overload with `line`.
 * Gated on YGGDRASIL_INTEGRATION_TESTS=1.
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";

// Names no other repo in the test database holds: calls without `repo` see all of them.
const P = "yggjoin";
const SVC = "YggJoinSvc";
const HENT = `${P}.${SVC}.hent`;
const FILE = `src/main/kotlin/${P}/${SVC}.kt`;
const RAD = `src/main/kotlin/${P}/YggJoinRad.kt`;

const FILES = {
  [FILE]: `package ${P}

class ${SVC} {
    fun hent(): Int = 0
    fun hent(a: Int): Int = a
    fun hent(a: Int, b: String): Int = hent(a)

    fun linje(a: Int): Int = a; fun linje(b: Int, c: Int): Int = b
    fun linje(): Int = 3
}

class Bruker(private val svc: ${SVC}) {
    fun en(): Int = svc.hent(1)
    fun to(): Int = svc.hent(1, "b")
    fun begge(): Int = svc.hent(1) +
        svc.hent(2, "c") +
        svc.hent(3)
    fun videre(): Int = en()
    fun linjer(): Int = svc.linje(1) + svc.linje(1, 2)
}
`,
  [`src/test/kotlin/${P}/${SVC}Test.kt`]: `package ${P}

class ${SVC}Test(private val svc: ${SVC}) {
    fun prover(): Int = svc.hent(1)
}
`,
  [`src/main/kotlin/${P}/YggJoinMange.kt`]: `package ${P}

class YggJoinMange {
${Array.from({ length: 12 }, (_, i) => `    fun mange(${Array.from({ length: i }, (_, j) => `a${j}: Int`).join(", ")}): Int = ${i}\n`).join("")}}
`,
  [RAD]: `package ${P}

object YggJoinRad {
    const val rad = 1; ${["e", "c", "f", "b", "d"].map((x) => `fun rad(${x}: Int): Int = ${x}; `).join("")}fun rad(a: Int): Int =
        a
}
`,
  [`src/main/java/${P}/YggJoinJava.java`]: `package ${P};

public class YggJoinJava {
    public YggJoinJava() {}
    public YggJoinJava(int x) {}
}
`,
};

type Row = { qualified_name: string; name: string; overload?: number; overloads?: number[]; depth?: number; edge_kind?: string };
type Reply = Record<string, any> & { affected: Row[]; callers: Row[]; callees: Row[] };
type Args = Parameters<typeof impactTool>[0];

const parse = (r: Awaited<ReturnType<typeof impactTool>>): Reply => {
  expect(r.isError, r.content[0].text).toBeUndefined();
  return JSON.parse(r.content[0].text.split("\nyggdrasil-trace-url:")[0]);
};
const impact = async (args: Args, tracer?: ImpactTracer) => parse(await impactTool(args, tracer));
const context = async (args: Args) => parse(await symbolContextTool(args));
const TOOLS = [["impact", impactTool], ["symbol_context", symbolContextTool]] as const;

describe.skipIf(!RUN)("a name several symbols share", () => {
  let a: FixtureRepo;
  let b: FixtureRepo;
  beforeAll(async () => {
    a = await createFixtureRepo(FILES);
    b = await createFixtureRepo(FILES);
  });
  afterAll(async () => {
    await a?.cleanup();
    await b?.cleanup();
  });

  const overload = (n: number, line: number, signature: string) =>
    ({ n, kind: "function", file: `${a.name}/${FILE}`, line, signature });
  const HENTS = () => [
    overload(1, 4, "fun hent(): Int = 0"),
    overload(2, 5, "fun hent(a: Int): Int = a"),
    overload(3, 6, "fun hent(a: Int, b: String): Int = hent(a)"),
  ];

  test("impact lists the overloads with their own counts, and each affected symbol once", async () => {
    const r = await impact({ qualified_name: HENT, repo: a.name });
    expect(Object.keys(r)).toEqual(["symbol", "overloads", "affected_total", "archetype_counts", "affected"]);
    expect(r.symbol).toEqual({ name: "hent", qualified_name: HENT, kind: "function", file_path: FILE, repo_name: a.name, archetype: "other" });
    expect(r.overloads).toEqual(HENTS().map((o, i) => ({ ...o, affected: [0, 5, 2][i] })));
    expect(r.affected_total).toBe(5);
    // `to` is 2 calls from overload 2, through overload 3, and one call from overload 3: the nearer one is kept.
    // Overload 3 calls overload 2 and is neither listed nor counted.
    expect(r.affected.map((e) => [e.qualified_name, e.depth, e.overloads])).toEqual([
      [`${P}.Bruker.begge`, 1, [2, 3]],
      [`${P}.Bruker.en`, 1, [2]],
      [`${P}.Bruker.to`, 1, [2, 3]],
      [`${P}.${SVC}Test.prover`, 1, [2]],
      [`${P}.Bruker.videre`, 2, [2]],
    ]);
    expect(r.archetype_counts).toEqual({ other: 4, test: 1 });
  });

  test("impact's counts are taken before archetype_exclude", async () => {
    const r = await impact({ qualified_name: HENT, repo: a.name, archetype_exclude: ["test"] });
    expect(r.affected.map((e) => e.name)).toEqual(["begge", "en", "to", "videre"]);
    expect(r.affected_total).toBe(5);
    expect(r.archetype_counts).toEqual({ other: 4, test: 1 });
    expect(r.overloads.map((o: { affected: number }) => o.affected)).toEqual([0, 5, 2]);
  });

  test("impact's trace starts at the first overload and holds the joined list once", async () => {
    const tracer = new ImpactTracer();
    const r = await impact({ qualified_name: HENT, repo: a.name }, tracer);
    const trace = tracer.toJSON();
    expect(trace.query).toEqual({ qualifiedName: HENT, repo: a.name, maxDepth: 3 });
    const [first] = (await symbolRows(a, HENT)).filter((s) => s.start_line === 4);
    expect(trace.start).toEqual({ symbolId: first.id, qualifiedName: HENT, kind: "function" });
    expect(trace.hops).toEqual([{ depth: 1, candidateCount: 4 }, { depth: 2, candidateCount: 1 }]);
    expect(trace.confidenceBuckets.map((x) => x.count)).toEqual([0, 4, 1, 0, 0]);
    expect(trace.finalCount).toBe(5);
    expect(trace.topResults.map((t) => t.symbolId)).toEqual(r.affected.map((e: any) => e.id));
  });

  test("symbol_context lists the overloads with their distinct callers, and every call with its overload", async () => {
    const r = await context({ qualified_name: HENT, repo: a.name });
    expect(Object.keys(r).slice(0, 3)).toEqual(["symbol", "overloads", "callers"]);
    expect(r.symbol).toMatchObject({ qualified_name: HENT, lines: "4-4" });
    // `begge` calls overload 2 twice: one caller, two rows.
    expect(r.overloads).toEqual(HENTS().map((o, i) => ({ ...o, callers: [0, 4, 2][i] })));
    expect(r.callers.map((c) => [c.overload, c.qualified_name])).toEqual([
      [2, `${P}.Bruker.begge`],
      [2, `${P}.Bruker.begge`],
      [2, `${P}.Bruker.en`],
      [2, HENT],
      [2, `${P}.${SVC}Test.prover`],
      [3, `${P}.Bruker.begge`],
      [3, `${P}.Bruker.to`],
    ]);
    expect(r.callees.map((c) => [c.overload, c.qualified_name])).toEqual([[3, HENT]]);
  });

  test.each(TOOLS)("%s: more than ten overloads are one answer, by short name too", async (_, tool) => {
    for (const qualified_name of [`${P}.YggJoinMange.mange`, "YggJoinMange.mange"]) {
      const r = parse(await tool({ qualified_name, repo: a.name }));
      expect(r.symbol.qualified_name).toBe(`${P}.YggJoinMange.mange`);
      expect(r.overloads.map((o: { n: number; line: number }) => [o.n, o.line])).toEqual(Array.from({ length: 12 }, (_, i) => [i + 1, i + 4]));
    }
  });

  test.each(TOOLS)("%s: a name in two repos gives candidates, and `repo` chooses", async (_, tool) => {
    for (const qualified_name of [HENT, `${SVC}.hent`]) {
      const r = parse(await tool({ qualified_name }));
      expect(r).toEqual({
        candidates: [a.name, b.name].sort().map((repo) => ({
          qualified_name: HENT, kind: "function", file: `${repo}/${FILE}`, lines: "4-4", overloads: 3,
        })),
        total: 2,
        note: "the same qualified_name is in several repos; call again with that qualified_name and repo (the first part of a candidate's `file`)",
      });
    }
    expect(parse(await tool({ qualified_name: HENT, repo: b.name })).overloads).toHaveLength(3);
  });

  test.each(TOOLS)("%s: several names, one of them in two repos", async (_, tool) => {
    await b.reindex({ "src/main/kotlin/yggjoin/Annen.kt": `package ${P}.annen\n\nclass ${SVC} {\n    fun hent(): Int = 9\n}\n` });
    try {
      const mixed = parse(await tool({ qualified_name: `${SVC}.hent` }));
      expect(mixed.total).toBe(3);
      expect(mixed.note).toBe(
        "several symbols match; call again with one qualified_name, and with repo (the first part of a candidate's `file`) for one that is in several repos",
      );
      // The same names, found by their last part. With two parts in front a shorter query can do better.
      const andRepo = ", and with repo (the first part of a candidate's `file`) for one that is in several repos";
      const fewer = ", or with fewer parts in front of the name";
      const cases: Array<[string, string | undefined, number, string]> = [
        ["nowhere.hent", undefined, 3, `found by the last part of the query alone: 2 qualified names; call again with a candidate's qualified_name${andRepo}`],
        [`wrong.${SVC}.hent`, undefined, 3, `found by the last part of the query alone: 2 qualified names; call again with a candidate's qualified_name${andRepo}${fewer}`],
        [`wrong/${SVC}.hent`, undefined, 3, `found by the last part of the query alone: 2 qualified names; call again with a candidate's qualified_name${andRepo}${fewer}`],
        ["nowhere.hent", b.name, 2, "found by the last part of the query alone, in the given repo: 2 qualified names; call again with a candidate's qualified_name"],
        [`wrong.${SVC}.hent`, b.name, 2, `found by the last part of the query alone, in the given repo: 2 qualified names; call again with a candidate's qualified_name${fewer}`],
      ];
      for (const [query, repo, total, note] of cases) {
        const r = parse(await tool({ qualified_name: query, repo }));
        expect([query, repo, r.total, r.note]).toEqual([query, repo, total, note]);
      }
    } finally {
      await b.reindex({}, ["src/main/kotlin/yggjoin/Annen.kt"]);
    }
  });

  test.each(TOOLS)("%s: one name in two repos, found by its last part only", async (_, tool) => {
    // The class matches too in the second query, and the third is the end of the qualified name:
    // the note says how the name was found, not what fails to match.
    for (const query of ["nowhere.hent", `wrong.${SVC}.hent`, `${SVC.slice(3)}.hent`]) {
      const r = parse(await tool({ qualified_name: query }));
      expect(r.candidates.map((c: Row) => c.qualified_name)).toEqual([HENT, HENT]);
      expect(r.note).toBe(
        "found by the last part of the query alone: one qualified name; call again with a candidate's qualified_name and repo (the first part of a candidate's `file`)",
      );
    }
  });

  test.each(TOOLS)("%s: `nowhere.hent` in one repo gives its one candidate, never an answer", async (_, tool) => {
    const r = parse(await tool({ qualified_name: "nowhere.hent", repo: a.name }));
    expect(r).toEqual({
      candidates: [{ qualified_name: HENT, kind: "function", file: `${a.name}/${FILE}`, lines: "4-4", overloads: 3 }],
      total: 1,
      note: "found by the last part of the query alone, in the given repo: one qualified name; call again with a candidate's qualified_name",
    });
  });

  test("`line` with one match gives today's answer for that overload, the overloads that call it included", async () => {
    const i = await impact({ qualified_name: HENT, repo: a.name, line: 5 });
    expect(Object.keys(i)).toEqual(["symbol", "affected", "archetype_counts"]);
    expect(i.affected.map((e) => [e.name, "overloads" in e]).sort()).toEqual(
      ["begge", "en", "hent", "prover", "to", "videre"].map((n) => [n, false]),
    );
    const c = await context({ qualified_name: `${SVC}.hent`, repo: a.name, line: 6 });
    expect(c).not.toHaveProperty("overloads");
    expect(c.symbol).toMatchObject({ lines: "6-6", signature: "fun hent(a: Int, b: String): Int = hent(a)" });
    expect(c.callers.map((x) => [x.name, "overload" in x])).toEqual([["begge", false], ["to", false]]);
  });

  test("`line` with several matches joins those that start there", async () => {
    const args = { qualified_name: `${P}.${SVC}.linje`, repo: a.name };
    const all = await impact(args);
    expect(all.overloads.map((o: any) => [o.n, o.line, o.affected])).toEqual([[1, 8, 1], [2, 8, 1], [3, 9, 0]]);
    const i = await impact({ ...args, line: 8 });
    expect(i.overloads.map((o: any) => [o.n, o.line])).toEqual([[1, 8], [2, 8]]);
    expect(i.affected.map((e) => [e.name, e.overloads])).toEqual([["linjer", [1, 2]]]);
    expect((await context({ ...args, line: 8 })).overloads.map((o: any) => [o.n, o.callers])).toEqual([[1, 1], [2, 1]]);
  });

  test.each(TOOLS)("%s: a `line` where none starts is an error that lists the lines there are", async (_, tool) => {
    const r = await tool({ qualified_name: HENT, repo: a.name, line: 7 });
    expect(r).toEqual({
      content: [{ type: "text", text: `${HENT} does not start on line 7. It starts on these lines: ${FILE}: 4, 5, 6` }],
      isError: true,
    });
    expect((await tool({ qualified_name: `${P}.Bruker.en`, repo: a.name, line: 1 })).isError).toBe(true); // one match too
  });

  test.each(TOOLS)("%s: `line` is ignored when the answer is candidates", async (_, tool) => {
    for (const args of [{ qualified_name: HENT }, { qualified_name: "nowhere.hent", repo: a.name }]) {
      const without = parse(await tool(args));
      expect(without.candidates[0].lines).toBe("4-4");
      for (const line of [5, 99]) expect(parse(await tool({ ...args, line }))).toEqual(without);
    }
  });

  test.each(TOOLS)("%s: symbols on one line are numbered by end line, kind and signature, also after a re-index", async (_, tool) => {
    const numbered = async () =>
      parse(await tool({ qualified_name: `${P}.YggJoinRad.rad`, repo: a.name }))
        .overloads.map((o: any) => [o.n, o.line, o.kind, o.signature.slice(0, 9)]);
    const expected = [
      ...["b", "c", "d", "e", "f"].map((x) => ["function", `fun rad(${x}`]), ["property", "const val"], ["function", "fun rad(a"],
    ].map((o, i) => [i + 1, 4, ...o]);
    expect(await numbered()).toEqual(expected);
    await a.reindex({ [RAD]: `${FILES[RAD]}// ${crypto.randomUUID()}\n` });
    expect(await numbered()).toEqual(expected);
  });

  test.each(TOOLS)("%s: a class with stored constructors answers with the class, and its constructors with theirs", async (_, tool) => {
    for (const qualified_name of ["YggJoinJava", `${P}.YggJoinJava`]) {
      const r = parse(await tool({ qualified_name, repo: a.name }));
      expect(r.symbol).toMatchObject({ qualified_name: `${P}.YggJoinJava`, kind: "class" });
      expect(r).not.toHaveProperty("overloads");
    }
    const own = parse(await tool({ qualified_name: "YggJoinJava.YggJoinJava", repo: a.name }));
    expect(own.overloads.map((o: any) => [o.kind, o.line])).toEqual([["constructor", 4], ["constructor", 5]]);
  });
});

async function symbolRows(repo: FixtureRepo, qualifiedName: string) {
  return sql<{ id: string; start_line: number }[]>`
    SELECT s.id, s.start_line FROM ci_symbols s JOIN ci_files f ON f.id = s.file_id JOIN ci_repos r ON r.id = f.repo_id
    WHERE r.name = ${repo.name} AND s.qualified_name = ${qualifiedName}`;
}
