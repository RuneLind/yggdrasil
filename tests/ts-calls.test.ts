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

describe("extractTsCalls: fix round 1", () => {
  test("a declaration inside a switch case shadows the module binding for the whole switch body", async () => {
    expect(await callsOf([
      "function F(k) {",
      "  switch (k) {",
      "    case 1: const foo = () => 1; foo();",
      "    default: bar();",
      "    case 2: { function bar() {} }",
      "  }",
      "  foo();",
      "}",
    ].join("\n"))).toEqual(["|none|foo|declared@3", "|none|bar|@4", "|none|foo|@7"]);
  });

  test("`this` is the owner's class only in its methods, accessors, arrow fields and arrows inside them", async () => {
    expect(await callsOf([
      "class A {",
      "  go() { this.a(); const f = () => this.b(); }",
      "  get g() { return this.c(); }",
      "  field = () => this.d();",
      "  static { this.e(); }",
      "  handlers = { onClick() { this.f(); } };",
      "  run() { const o = { m() { this.g(); }, n: function () { this.h(); } }; function i() { this.i(); } }",
      "}",
      "function free() { this.j(); }",
      "this.k();",
    ].join("\n"))).toEqual([
      "this|this|a|@2", "this|this|b|@2", "this|this|c|@3", "this|this|d|@4", "this|this|e|declared@5",
      "this|this|f|declared@6",
      "this|this|g|declared@7", "this|this|h|declared@7", "this|this|i|declared@7",
      "this|this|j|declared@9", "this|this|k|@10",
    ]);
  });
});

describe("extractTsCalls: fix round 2", () => {
  test("`this` in a class expression or an abstract class nested in a method is not the owner's class", async () => {
    expect(await callsOf([
      "class A {",
      "  save() {}",
      "  run() { const X = class { m() { this.save(); } }; }",
      "  run2() { abstract class C { m() { this.save(); } } }",
      "  ok() { this.save(); }",
      "}",
    ].join("\n"))).toEqual(["this|this|save|declared@3", "this|this|save|declared@4", "this|this|save|@5"]);
  });

  test("a stored arrow field's `this` is its class; a plain field initializer's and a static block's are not the owner's", async () => {
    // L sits in a non-arrow function, so each answer comes from L's member, not from outside.
    expect(await callsOf([
      "function outer() {",
      "  class L {",
      "    save() {}",
      "    h = () => this.save();",
      "    x = this.save();",
      "    static { this.save(); }",
      "  }",
      "}",
    ].join("\n"))).toEqual(["this|this|save|@4", "this|this|save|declared@5", "this|this|save|declared@6"]);
  });

  test("a generator function, declared or expression, rebinds `this`", async () => {
    expect(await callsOf([
      "class A {",
      "  run() {",
      "    function* g() { this.save(); }",
      "    const k = function* () { this.save(); };",
      "  }",
      "}",
    ].join("\n"))).toEqual(["this|this|save|declared@3", "this|this|save|declared@4"]);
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
  callerStatic: false, receiver: null, receiverKind: "none", method: "f", declared: false, line: 1, ...over,
});

const sym = (
  id: string, fileId: string, name: string, kind = "function", parentId: string | null = null, isLocal = false, line = 1,
) => ({ id, fileId, name, kind, parentId, isLocal, isStatic: false, line });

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

  test("this.m() reaches only the class's own direct member, never a local object-literal method", () => {
    const out = resolveTsCalls({
      ...base,
      symbols: [
        ...base.symbols,
        sym("A", "app", "A", "class"),
        sym("objSave", "app", "save", "method", "A", true, 2),
        sym("go", "app", "go", "method", "A", false, 4),
        sym("save", "app", "save", "method", "A", false, 5),
      ],
      sites: [site({ sourceId: "go", callerParentId: "A", receiver: "this", receiverKind: "this", method: "save", line: 4 })],
    });
    expect(out.edges.map((e) => `${e.targetId} ${e.resolution}`)).toEqual(["save local"]);
  });

  test("a `this` the extractor marks as not the class's stays unresolved", () => {
    const sites = [true, false].map((declared) =>
      site({ sourceId: "go", callerParentId: "A", receiver: "this", receiverKind: "this", method: "m", declared }));
    const out = resolveTsCalls({
      ...base, sites,
      symbols: [...base.symbols, sym("A", "app", "A", "class"), sym("go", "app", "go", "method", "A"), sym("m", "app", "m", "method", "A")],
    });
    expect(out.unresolved["this-member"]).toBe(1);
    expect(out.edges.map((e) => `${e.targetId} ${e.resolution}`)).toEqual(["m local"]);
  });

  test("this.m() in a static member reaches only static members; in an instance member only instance members", () => {
    const out = resolveTsCalls({
      ...base,
      symbols: [
        ...base.symbols,
        sym("S", "app", "S", "class"),
        { ...sym("inst", "app", "inst", "method", "S", false, 2), isStatic: false },
        { ...sym("st", "app", "st", "method", "S", false, 3), isStatic: true },
        { ...sym("sm", "app", "sm", "method", "S", false, 4), isStatic: true },
        { ...sym("go", "app", "go", "method", "S", false, 5), isStatic: false },
        { ...sym("create", "app", "create", "method", "S", false, 6), isStatic: true },
        { ...sym("createI", "app", "create", "method", "S", false, 7), isStatic: false },
      ],
      sites: [
        site({ sourceId: "st", callerParentId: "S", callerStatic: true, receiver: "this", receiverKind: "this", method: "inst", line: 3 }),
        site({ sourceId: "go", callerParentId: "S", callerStatic: false, receiver: "this", receiverKind: "this", method: "sm", line: 5 }),
        site({ sourceId: "st", callerParentId: "S", callerStatic: true, receiver: "this", receiverKind: "this", method: "sm", line: 3 }),
        site({ sourceId: "go", callerParentId: "S", callerStatic: false, receiver: "this", receiverKind: "this", method: "inst", line: 5 }),
        site({ sourceId: "go", callerParentId: "S", callerStatic: false, receiver: "this", receiverKind: "this", method: "create", line: 5 }),
        site({ sourceId: "st", callerParentId: "S", callerStatic: true, receiver: "this", receiverKind: "this", method: "create", line: 3 }),
      ],
    });
    expect(out.edges.map((e) => `${e.sourceId}->${e.targetId}`).sort()).toEqual(["go->createI", "go->inst", "st->create", "st->sm"]);
    expect(out.unresolved["this-member"]).toBe(2);
  });

  test("two sites on one line reaching one target keep the strongest tag, static over local over chain, in any order", () => {
    const sites = [
      site({ id: "1", receiver: "Nav", receiverKind: "static-type", method: "Alert", line: 3 }),
      site({ id: "2", method: "Alert", line: 3 }),
      site({ id: "3", method: "lokal", line: 4 }),
      site({ id: "4", receiver: "Nav", receiverKind: "static-type", method: "lokal", line: 4 }),
      site({ id: "5", callerParentId: "A", receiver: "this", receiverKind: "this", method: "m", line: 5 }),
      site({ id: "6", method: "m", line: 5 }),
    ];
    const input = {
      ...base,
      bindings: [
        ...base.bindings,
        { fileId: "nav", role: "export" as const, name: "Alert", symbolId: "alert", targetFileId: null },
        { fileId: "app", role: "import" as const, name: "Alert", symbolId: "alert", targetFileId: null },
        { fileId: "nav", role: "export" as const, name: "lokal", symbolId: "lokal", targetFileId: null },
        { fileId: "app", role: "import" as const, name: "m", symbolId: "m", targetFileId: null },
      ],
      symbols: [
        ...base.symbols, sym("alert", "nav", "Alert"), sym("lokal", "app", "lokal"),
        sym("A", "app", "A", "class"), sym("m", "app", "m", "method", "A"),
      ],
    };
    const tags = (s: TsCallSite[]) => resolveTsCalls({ ...input, sites: s }).edges.map((e) => `${e.targetId} ${e.resolution} @${e.line}`);
    const strongest = ["alert static @3", "lokal local @4", "m static @5"];
    expect(tags(sites)).toEqual(strongest);
    expect(tags([...sites].reverse())).toEqual(strongest);
  });

  test("a call of the caller itself is resolved but gives no edge", () => {
    const out = resolveTsCalls({ ...base, sites: [site({ method: "caller" })] });
    expect(out.resolved.local).toBe(1);
    expect(out.edges).toEqual([]);
  });
});
