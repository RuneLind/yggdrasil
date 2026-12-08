import { describe, test, expect } from "bun:test";
import { initParser, loadLanguage, parseSource } from "../src/indexer/parser.ts";
import { extractTsCalls, extractTsStaticProperties } from "../src/indexer/ts-calls.ts";
import type { ExtractedCall } from "../src/indexer/scope-walk.ts";
import { resolveTsCalls, type TsCallInput, type TsCallSite } from "../src/indexer/ts-call-resolver.ts";

async function parsed<T>(source: string, read: (root: Parameters<typeof extractTsCalls>[0]) => T): Promise<T> {
  await initParser();
  const tree = parseSource(source, await loadLanguage("tsx"))!;
  try {
    return read(tree.rootNode);
  } finally {
    tree.delete();
  }
}

const callsOf = (source: string) =>
  parsed(source, (root) => {
    const calls: ExtractedCall[] = [];
    extractTsCalls(root, source, calls);
    // receiver|kind|method|declared@line
    return calls.map((c) => `${c.receiver ?? ""}|${c.receiverKind}|${c.methodName}|${c.receiverDeclared ? "declared" : ""}@${c.line}`);
  });

describe("extractTsCalls", () => {
  test("member chains, this, JSX tags; intrinsic elements and fragments are not sites", async () => {
    expect(await callsOf([
      "f();",
      "Api.Trygdeavgift.hent(1, 2);",
      "a?.b();",
      "this.m();",
      "this.props.cb();",
      "<div><Foo /><Nav.Alert>x</Nav.Alert><></></div>;",
    ].join("\n"))).toEqual([
      "|none|f|@1",
      "Api.Trygdeavgift|static-type|hent|@2",
      "a|identifier|b|@3",
      "this|this|m|@4",
      "this.props|chain-or-expression|cb|@5",
      "|none|Foo|@6",
      "Nav|static-type|Alert|@6",
    ]);
  });

  test("a callee that is not an identifier path is a site with no receiver", async () => {
    expect(await callsOf("f()();\nxs[0]();")).toEqual([
      "|chain-or-expression|f()|@1",
      "|none|f|@1",
      "|chain-or-expression|xs[0]|@2",
    ]);
  });

  test("a head declared by a parameter, destructuring, a local, a for header or a catch is marked declared", async () => {
    const out = await callsOf([
      "function g(p, { q, r: s, ...t }, [u = dflt]) {",
      "  p(); q(); s(); t(); u(); dflt();",
      "  const loc = 1; let [x] = y;",
      "  loc(); x();",
      "  function inner() {}",
      "  inner();",
      "  for (const it of xs) it();",
      "  try {} catch (e) { e(); }",
      "}",
      "p();",
    ].join("\n"));
    expect(out).toEqual([
      "|none|p|declared@2", "|none|q|declared@2", "|none|s|declared@2", "|none|t|declared@2", "|none|u|declared@2",
      "|none|dflt|@2",
      "|none|loc|declared@4", "|none|x|declared@4",
      "|none|inner|declared@6",
      "|none|it|declared@7",
      "|none|e|declared@8",
      "|none|p|@10",
    ]);
  });

  test("a declared head marks the whole chain", async () => {
    expect(await callsOf("const f = (Api) => Api.X.g();")).toEqual(["Api.X|static-type|g|declared@1"]);
  });
});

describe("extractTsStaticProperties", () => {
  test("module-level `X.p = Y` with identifiers on both sides only", async () => {
    const source = [
      "Table.DataCell = DataCell;",
      "Table.Header = NavTable.Header;",
      'Comp.ID = "ID";',
      "function f() { Inner.p = Q; }",
    ].join("\n");
    expect(await parsed(source, (root) => extractTsStaticProperties(root, source))).toEqual([
      { object: "Table", property: "DataCell", value: "DataCell", line: 1 },
    ]);
  });
});

const site = (over: Partial<TsCallSite>): TsCallSite => ({
  id: crypto.randomUUID(), fileId: "app", sourceId: "caller", callerParentId: null,
  receiver: null, receiverKind: "none", method: "f", declared: false, line: 1, ...over,
});

const sym = (id: string, fileId: string, name: string, kind = "function", parentId: string | null = null) =>
  ({ id, fileId, name, kind, parentId, isLocal: false, line: 1 });

describe("resolveTsCalls", () => {
  const base: Omit<TsCallInput, "sites"> = {
    bindings: [
      { fileId: "app", role: "import", name: "Nav", symbolId: null, targetFileId: "nav" },
      { fileId: "nav", role: "export", name: "Table", symbolId: "table", targetFileId: null },
      { fileId: "app", role: "import", name: "Props", symbolId: "props", targetFileId: null },
    ],
    imports: [
      { fileId: "app", local: "React", specifier: "react" },
      { fileId: "app", local: "missing", specifier: "./missing" },
    ],
    symbols: [
      sym("table", "tablefile", "Table"), sym("cell", "tablefile", "DataCell"), sym("props", "types", "Props", "interface"),
      sym("caller", "app", "caller"),
    ],
    statics: [{ fileId: "tablefile", object: "Table", property: "DataCell", value: "DataCell" }],
  };
  const reasonOf = (s: Partial<TsCallSite>) => {
    const out = resolveTsCalls({ ...base, sites: [site(s)] });
    const reason = Object.entries(out.unresolved).find(([, n]) => n > 0)?.[0];
    return reason ?? out.edges.map((e) => `${e.targetId} ${e.resolution}`).join(",");
  };

  test("each outcome", () => {
    expect(reasonOf({ receiver: "Nav.Table", method: "DataCell" })).toBe("cell chain");
    expect(reasonOf({ receiver: "Nav.Table", method: "Missing" })).toBe("member-of-symbol");
    expect(reasonOf({ receiver: "Nav", method: "Gone" })).toBe("no-export");
    expect(reasonOf({ method: "Nav" })).toBe("namespace-called");
    expect(reasonOf({ method: "Props" })).toBe("not-callable");
    expect(reasonOf({ method: "React" })).toBe("package-import");
    expect(reasonOf({ method: "missing" })).toBe("unresolved-import");
    expect(reasonOf({ method: "nothing" })).toBe("no-binding");
    expect(reasonOf({ method: "Nav", declared: true })).toBe("local-binding");
    expect(reasonOf({ receiver: "this", receiverKind: "this", method: "m" })).toBe("this-member");
    expect(reasonOf({ receiverKind: "chain-or-expression", method: "f()" })).toBe("expression");
  });

  test("a call of the caller itself is resolved but gives no edge", () => {
    const out = resolveTsCalls({ ...base, sites: [site({ method: "caller" })] });
    expect(out.resolved.local).toBe(1);
    expect(out.edges).toEqual([]);
  });
});
