import { describe, test, expect } from "bun:test";
import { initParser, loadLanguage, parseSource, extensionToLanguage, type SupportedLanguage } from "../src/indexer/parser.ts";
import { extractSymbols, buildQualifiedNames, tsModuleName } from "../src/indexer/symbol-extractor.ts";
import { classifyArchetype } from "../src/search/archetype.ts";

/** `kind qualified_name` (plus ` local` with `showLocal`) for every extracted symbol, in source order. */
async function qualified(lang: SupportedLanguage, path: string, source: string, showLocal = false): Promise<string[]> {
  await initParser();
  const language = await loadLanguage(lang);
  const tree = parseSource(source, language)!;
  try {
    const result = extractSymbols(source, tree, lang, language, path);
    const names = buildQualifiedNames(result);
    return result.symbols.map((s, i) => `${s.kind} ${names[i]}${showLocal && s.isLocal ? " local" : ""}`);
  } finally {
    tree.delete();
  }
}

describe("tsModuleName", () => {
  test("strips the extension and replaces every other dot", () => {
    expect(tsModuleName("src/hooks/useCallbackState.ts")).toBe("src/hooks/useCallbackState");
    expect(tsModuleName("src/felleskomponenter/x/foo.test.tsx")).toBe("src/felleskomponenter/x/foo_test");
    expect(tsModuleName(".storybook/main.js")).toBe("_storybook/main");
    expect(tsModuleName("a.b/c")).toBe("a_b/c");
  });
});

describe("TypeScript symbols", () => {
  test("top-level const/let/var functions are functions; class arrow fields are methods; nested arrows are not stored", async () => {
    const got = await qualified("tsx", "src/a/mod.tsx", [
      "export const a = () => 1;",
      "const b = function () {}, c = async (x: number) => x;",
      "var d = function named() {};",
      "const notFn = 1;",
      "export default function Alert() { const inner = () => 2; return inner(); }",
      "class K { f = () => 1; #g = function () {}; static h = async () => {}; v = 3; m() {} }",
      "interface Props { x: number }",
    ].join("\n"));
    expect(got).toEqual([
      "function src/a/mod.a",
      "function src/a/mod.b",
      "function src/a/mod.c",
      "function src/a/mod.d",
      "function src/a/mod.Alert",
      "class src/a/mod.K",
      "method src/a/mod.K.f",
      "method src/a/mod.K.#g",
      "method src/a/mod.K.h",
      "method src/a/mod.K.m",
      "interface src/a/mod.Props",
    ]);
  });

  test("declarations in an arrow, function expression, method or generator body are local, as in a function", async () => {
    const got = await qualified("tsx", "src/p.tsx", [
      "export const Comp = () => { function helper() {} class Inner {} interface I {} };",
      "export const fe = function () { function h2() {} };",
      "function outer() { function h3() {} }",
      "class C { m() { function h4() {} } }",
      "function* gen() { function h5() {} }",
      "function helper() {}",
    ].join("\n"), true);
    expect(got).toEqual([
      "function src/p.Comp",
      "function src/p.helper local",
      "class src/p.Inner local",
      "interface src/p.I local",
      "function src/p.fe",
      "function src/p.h2 local",
      "function src/p.outer",
      "function src/p.h3 local",
      "class src/p.C",
      "method src/p.C.m",
      "function src/p.C.h4 local",
      "function src/p.h5 local",
      "function src/p.helper",
    ]);
  });

  test("a class-field arrow is a method only in a class declaration (local or not)", async () => {
    const got = await qualified("tsx", "src/a/cls.tsx", [
      "const K = class { kh = () => 1; };",
      "export default class { dh = () => 2; }",
      "function f() { class L { lh = () => 3; } }",
      "export const g = () => { class M { mh = () => 4; } };",
      "class N { nh = () => 5; }",
    ].join("\n"), true);
    expect(got).toEqual([
      "function src/a/cls.f",
      "class src/a/cls.L local",
      "method src/a/cls.L.lh",
      "function src/a/cls.g",
      "class src/a/cls.M local",
      "method src/a/cls.M.mh",
      "class src/a/cls.N",
      "method src/a/cls.N.nh",
    ]);
  });

  test("a class declared in a function keeps its arrow fields as methods, parented like its methods", async () => {
    await initParser();
    const language = await loadLanguage("tsx");
    const source = "function f() { class L { lm() {} lh = () => 3; } }\n";
    const tree = parseSource(source, language)!;
    try {
      const { symbols } = extractSymbols(source, tree, "tsx", language, "src/a/cls.tsx");
      const row = (name: string) => {
        const s = symbols.find((x) => x.name === name)!;
        return s && { kind: s.kind, parent: s.parentIndex === null ? null : symbols[s.parentIndex].name, local: s.isLocal };
      };
      expect(row("lm")).toEqual({ kind: "method", parent: "L", local: false });
      expect(row("lh")).toEqual(row("lm"));
    } finally {
      tree.delete();
    }
  });

  test("an abstract class is not stored as a class: its arrow fields are dropped, its methods stored without a parent", async () => {
    expect(await qualified("tsx", "src/a/abs.tsx", "abstract class A { f = () => 1; m() {} }\n", true))
      .toEqual(["method src/a/abs.m"]);
  });

  test("an object literal's method is local, in a class field initializer and at module level", async () => {
    expect(await qualified("tsx", "src/p1.tsx", [
      "class B { handlers = { onClick() {} }; go() {} }",
      "export const api = { get() {} };",
    ].join("\n"), true)).toEqual([
      "class src/p1.B",
      "method src/p1.B.onClick local",
      "method src/p1.B.go",
      "method src/p1.get local",
    ]);
  });

  test("a TypeScript method or field is static by its `static` keyword, not by the word on its first line", async () => {
    await initParser();
    const language = await loadLanguage("tsx");
    const source = 'class S {\n  isStatic() { return "static"; } static st() {} static sf = () => 1; inst = () => 2;\n}\n';
    const tree = parseSource(source, language)!;
    try {
      const { symbols } = extractSymbols(source, tree, "tsx", language, "src/s.tsx");
      expect(symbols.map((s) => `${s.name} ${s.isStatic}`)).toEqual(["S false", "isStatic false", "st true", "sf true", "inst false"]);
    } finally {
      tree.delete();
    }
  });

  test("a const function's signature is its statement", async () => {
    await initParser();
    const language = await loadLanguage("typescript");
    const source = "export const useFoo = (x: string): number =>\n  x.length;\n";
    const tree = parseSource(source, language)!;
    try {
      const [sym] = extractSymbols(source, tree, "typescript", language, "src/useFoo.ts").symbols;
      expect(sym.signature).toBe("const useFoo = (x: string): number =>");
      expect([sym.startLine, sym.endLine]).toEqual([1, 2]);
    } finally {
      tree.delete();
    }
  });

  test(".js and .jsx parse as tsx", async () => {
    expect(extensionToLanguage(".js")).toBe("tsx");
    expect(extensionToLanguage(".jsx")).toBe("tsx");
    expect(await qualified("tsx", "src/x/velger.jsx", "export const Velger = (p) => <div>{p.x}</div>;\n"))
      .toEqual(["function src/x/velger.Velger"]);
  });

  test("without a path a TypeScript file has no package (Java keeps its own)", async () => {
    await initParser();
    const language = await loadLanguage("typescript");
    const tree = parseSource("function f() {}", language)!;
    try {
      expect(extractSymbols("function f() {}", tree, "typescript", language).packageName).toBeNull();
    } finally {
      tree.delete();
    }
    expect(await qualified("java", "src/main/java/p/A.java", "package p;\nclass A { void m() {} }\n"))
      .toEqual(["class p.A", "method p.A.m"]);
  });
});

describe("archetype for TypeScript and JavaScript files", () => {
  const fn = (file_path: string, qualified_name: string) =>
    classifyArchetype({ name: qualified_name.split(".").pop()!, qualified_name, file_path, kind: "function" });

  test("*.test.* and *.spec.* are tests", () => {
    expect(fn("src/hooks/useCallbackState.test.ts", "src/hooks/useCallbackState_test.f")).toBe("test");
    expect(fn("src/x/velger.spec.jsx", "src/x/velger_spec.f")).toBe("test");
    expect(fn("src/hooks/useCallbackState.ts", "src/hooks/useCallbackState.f")).toBe("other");
  });

  test("js/jsx basenames are stripped like ts", () => {
    expect(fn("src/x/fooService.js", "m.f")).toBe("service");
    expect(fn("src/x/barMapper.jsx", "m.f")).toBe("mapper");
  });
});
