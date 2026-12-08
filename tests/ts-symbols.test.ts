import { describe, test, expect } from "bun:test";
import { initParser, loadLanguage, parseSource, extensionToLanguage, type SupportedLanguage } from "../src/indexer/parser.ts";
import { extractSymbols, buildQualifiedNames, tsModuleName } from "../src/indexer/symbol-extractor.ts";
import { classifyArchetype } from "../src/search/archetype.ts";

/** `kind qualified_name` for every extracted symbol, in source order. */
async function qualified(lang: SupportedLanguage, path: string, source: string): Promise<string[]> {
  await initParser();
  const language = await loadLanguage(lang);
  const tree = parseSource(source, language)!;
  try {
    const result = extractSymbols(source, tree, lang, language, path);
    const names = buildQualifiedNames(result);
    return result.symbols.map((s, i) => `${s.kind} ${names[i]}`);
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
