import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { createFixtureRepo, type FixtureRepo } from "./helpers/fixture-repo.ts";
import { symbolContextTool } from "../src/mcp/server.ts";

/**
 * symbol_context's short-name fallback through the real handler, on TypeScript fixtures
 * indexed by the real indexer (module-prefixed qualified names).
 *
 * Run with: `YGGDRASIL_INTEGRATION_TESTS=1 bun test tests/symbol-context-fallback.integration.test.ts`
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";

// Names no other indexed repo holds: unfiltered calls below see the whole shared DB.
const FN = "useYggFallbackHook";
const IFACE = "YggFallbackProps";

type Reply = { symbol?: { qualified_name: string; kind: string; file: string }; candidates?: { qualified_name: string; file: string }[]; total?: number; note?: string };

async function call(qualified_name: string, repo?: string): Promise<Reply | string> {
  const text = (await symbolContextTool({ qualified_name, repo })).content[0].text;
  try {
    return JSON.parse(text) as Reply;
  } catch {
    return text;
  }
}

describe.skipIf(!RUN)("symbol_context short-name fallback", () => {
  let a: FixtureRepo;
  let b: FixtureRepo;

  beforeAll(async () => {
    const props: Record<string, string> = {};
    for (let i = 0; i < 12; i++) props[`src/p${String(i).padStart(2, "0")}/view.tsx`] = `interface ${IFACE} { x: number }\n`;
    a = await createFixtureRepo({
      [`src/hooks/${FN}.ts`]: `export const ${FN} = () => 1;\n`,
      ...props,
    }, ["typescript", "tsx"]);
    b = await createFixtureRepo({ [`lib/${FN}.js`]: `export function ${FN}() { return 2; }\n` }, ["typescript", "tsx"]);
  });

  afterAll(async () => {
    await a?.cleanup();
    await b?.cleanup();
  });

  test("an exact qualified name still answers with its context", async () => {
    const r = await call(`src/hooks/${FN}.${FN}`, a.name) as Reply;
    expect(r.symbol?.qualified_name).toBe(`src/hooks/${FN}.${FN}`);
  });

  test("one name match for a bare name answers with its context", async () => {
    const r = await call(FN, a.name) as Reply;
    expect(r.symbol).toMatchObject({ qualified_name: `src/hooks/${FN}.${FN}`, kind: "function", file: `${a.name}/src/hooks/${FN}.ts` });
  });

  test("one suffix match at a `.` or `/` boundary answers with its context", async () => {
    expect((await call(`${FN}.${FN}`, a.name) as Reply).symbol?.qualified_name).toBe(`src/hooks/${FN}.${FN}`);
    expect((await call(`hooks/${FN}.${FN}`, a.name) as Reply).symbol?.qualified_name).toBe(`src/hooks/${FN}.${FN}`);
  });

  test("several matches answer with at most 10 candidates in path order, a total and no context", async () => {
    const r = await call(IFACE, a.name) as Reply;
    expect(r.symbol).toBeUndefined();
    expect(r.total).toBe(12);
    expect(r.note).toBe("several symbols match; call again with one qualified_name");
    expect(r.candidates!.map((c) => c.qualified_name)).toEqual(
      Array.from({ length: 10 }, (_, i) => `src/p${String(i).padStart(2, "0")}/view.${IFACE}`),
    );
  });

  test("a dotted query whose qualifier matches nothing lists its one name match instead of picking it", async () => {
    const r = await call(`nowhere.${FN}`, a.name) as Reply;
    expect(r.symbol).toBeUndefined();
    expect(r.candidates!.map((c) => c.qualified_name)).toEqual([`src/hooks/${FN}.${FN}`]);
    expect(r.total).toBe(1);
    expect(r.note).toBe(
      "no qualified name ends with the whole query, but one has its last part as its name; call again with a candidate's qualified_name",
    );
  });

  test("the repo filter applies; without it both repos' matches are candidates, by repo", async () => {
    expect((await call(FN, b.name) as Reply).symbol?.file).toBe(`${b.name}/lib/${FN}.js`);
    const r = await call(FN) as Reply;
    expect(r.symbol).toBeUndefined();
    expect(r.candidates!.map((c) => c.file)).toEqual(
      [`${a.name}/src/hooks/${FN}.ts`, `${b.name}/lib/${FN}.js`].sort(),
    );
  });

  test("no match, and LIKE wildcards are literal", async () => {
    expect(await call("noSuchYggSymbol", a.name)).toBe("No symbol found matching: noSuchYggSymbol");
    expect(await call(`${FN.slice(0, -1)}_`, a.name)).toBe(`No symbol found matching: ${FN.slice(0, -1)}_`);
  });
});

// A Java class's constructor shares its suffix (`p.Svc` and `p.Svc.Svc`).
const SVC = "YggCtorFallbackService";
const MIX = "YggCtorFallbackMixed";
const ONE = "YggCtorFallbackSingle";

describe.skipIf(!RUN)("symbol_context short-name fallback: a class and its constructors", () => {
  let j: FixtureRepo;

  beforeAll(async () => {
    j = await createFixtureRepo({
      [`src/main/java/p/q/${SVC}.java`]:
        `package p.q;\npublic class ${SVC} {\n  public ${SVC}(int x) {}\n  public ${SVC}(String s) {}\n  void run() {}\n}\n`,
      [`src/main/java/p/q/${MIX}.java`]: `package p.q;\npublic class ${MIX} {\n  public ${MIX}() {}\n}\n`,
      [`src/main/java/p/q/${ONE}.java`]: `package p.q;\npublic class ${ONE} {\n  public ${ONE}(int x) {}\n}\n`,
      [`src/main/kotlin/r/Mixed.kt`]: `package r\n\nfun ${MIX}(): Int = 1\n`,
    });
  });

  afterAll(async () => {
    await j?.cleanup();
  });

  test("the class's simple name answers with the class's context, not its constructors as candidates", async () => {
    const r = await call(SVC, j.name) as Reply;
    expect(r.candidates).toBeUndefined();
    expect(r.symbol).toMatchObject({ qualified_name: `p.q.${SVC}`, kind: "class" });
  });

  test("a dotted query matching a class and its own constructors by name only lists the class alone with the name-only note", async () => {
    for (const cls of [ONE, SVC]) {
      const r = await call(`nowhere.${cls}`, j.name) as Reply;
      expect(r.symbol).toBeUndefined();
      expect(r.total).toBe(1);
      expect(r.candidates!.map((c) => c.qualified_name)).toEqual([`p.q.${cls}`]);
      expect(r.note).toBe(
        "no qualified name ends with the whole query, but one has its last part as its name; call again with a candidate's qualified_name",
      );
    }
  });

  test("a match besides the class and its constructors gives candidates, the constructors left out", async () => {
    const r = await call(MIX, j.name) as Reply;
    expect(r.symbol).toBeUndefined();
    expect(r.candidates!.map((c) => c.qualified_name)).toEqual([`p.q.${MIX}`, `r.${MIX}`]);
    expect(r.total).toBe(2);
    expect(r.note).toBe("several symbols match; call again with one qualified_name");
  });
});
