import { describe, test, expect } from "bun:test";
import { initParser, loadLanguage, parseSource } from "../src/indexer/parser.ts";
import { tsModuleBindings } from "../src/indexer/symbol-extractor.ts";
import { resolveRelativeSpecifier, resolveTsModules, MAX_REEXPORT_HOPS } from "../src/indexer/import-resolver.ts";

async function bindingsOf(source: string) {
  await initParser();
  const tree = parseSource(source, await loadLanguage("tsx"))!;
  try {
    return tsModuleBindings(tree.rootNode, source);
  } finally {
    tree.delete();
  }
}

describe("tsModuleBindings", () => {
  test("reads named, default, namespace, aliased and type imports; skips side-effect imports", async () => {
    const { imports } = await bindingsOf([
      'import D, { a, b as c, type T } from "./x";',
      'import * as NS from "../y";',
      'import "./side.css";',
    ].join("\n"));
    expect(imports.map((i) => `${i.local}=${i.imported}@${i.specifier}`)).toEqual([
      "D=default@./x", "a=a@./x", "c=b@./x", "T=T@./x", "NS=*@../y",
    ]);
  });

  test("reads every export form", async () => {
    const { exports } = await bindingsOf([
      "export default connect(m)(Comp);",
      "export { X, Y as Z };",
      'export { default as W } from "./w";',
      'export * from "./s";',
      'export * as NN from "./n";',
      "export const u = 1, v = () => 2;",
      "export function fn() {}",
      "export default () => 1;",
      "export default withRouter(memo(Inner));",
    ].join("\n"));
    expect(exports.map((e) => [e.exported, e.local, e.specifier, e.imported, e.wrapped].join("|"))).toEqual([
      "default|Comp|||true",
      "X|X|||false",
      "Z|Y|||false",
      "W||./w|default|false",
      "||./s|*|false",
      "NN||./n|*|false",
      "u|u|||false",
      "v|v|||false",
      "fn|fn|||false",
      "default||||false",
      "default|Inner|||true",
    ]);
  });
});

describe("resolveRelativeSpecifier", () => {
  const files = new Set(["src/a.ts", "src/b.tsx", "src/c.js", "src/d.jsx", "src/hooks/index.ts", "src/x.ts", "src/x/index.ts", "src/e.ts"]);
  test("exact file, then .ts/.tsx/.js/.jsx, then index.*", () => {
    expect(resolveRelativeSpecifier("src/m.ts", "./a.ts", files)).toBe("src/a.ts");
    expect(resolveRelativeSpecifier("src/m.ts", "./a", files)).toBe("src/a.ts");
    expect(resolveRelativeSpecifier("src/m.ts", "./b", files)).toBe("src/b.tsx");
    expect(resolveRelativeSpecifier("src/m.ts", "./c", files)).toBe("src/c.js");
    expect(resolveRelativeSpecifier("src/m.ts", "./d", files)).toBe("src/d.jsx");
    expect(resolveRelativeSpecifier("src/deep/m.ts", "../hooks", files)).toBe("src/hooks/index.ts");
    expect(resolveRelativeSpecifier("src/hooks/m.ts", ".", files)).toBe("src/hooks/index.ts");
    expect(resolveRelativeSpecifier("src/m.ts", "./x", files)).toBe("src/x.ts");
    expect(resolveRelativeSpecifier("src/m.ts", "./e.js", files)).toBe("src/e.ts");
  });
  test("packages, paths above the root and missing files are null", () => {
    expect(resolveRelativeSpecifier("src/m.ts", "react", files)).toBeNull();
    expect(resolveRelativeSpecifier("src/m.ts", "../../a", files)).toBeNull();
    expect(resolveRelativeSpecifier("src/m.ts", "./nope", files)).toBeNull();
    expect(resolveRelativeSpecifier("src/m.ts", "./a.less", files)).toBeNull();
  });
});

describe("resolveTsModules", () => {
  const exp = (fileId: string, exported: string | null, rest: { local?: string; specifier?: string; imported?: string; wrapped?: boolean }) =>
    ({ fileId, exported, local: rest.local ?? null, specifier: rest.specifier ?? null, imported: rest.imported ?? null, wrapped: rest.wrapped ?? false });

  test(`follows re-exports at most ${MAX_REEXPORT_HOPS} hops`, () => {
    const chain = (n: number) => {
      const files = Array.from({ length: n + 1 }, (_, i) => ({ id: `f${i}`, path: `m${i}.ts` }));
      const exports = files.slice(0, n).map((f, i) => exp(f.id, null, { specifier: `./m${i + 1}`, imported: "*" }));
      exports.push(exp(`f${n}`, "x", { local: "x" }));
      return resolveTsModules({
        files: [...files, { id: "user", path: "user.ts" }],
        imports: [{ fileId: "user", local: "x", imported: "x", specifier: "./m0" }],
        exports,
        symbols: [{ fileId: `f${n}`, id: "sym", name: "x", kind: "function" }],
      });
    };
    expect(chain(MAX_REEXPORT_HOPS).imports).toEqual([{ fileId: "user", name: "x", target: { symbolId: "sym" } }]);
    expect(chain(MAX_REEXPORT_HOPS + 1).imports).toEqual([]);
    expect(chain(MAX_REEXPORT_HOPS + 1).unresolved["hop-limit"]).toBe(1);
  });

  test("an export * cycle ends unresolved", () => {
    const r = resolveTsModules({
      files: [{ id: "a", path: "a.ts" }, { id: "b", path: "b.ts" }, { id: "u", path: "u.ts" }],
      imports: [{ fileId: "u", local: "x", imported: "x", specifier: "./a" }],
      exports: [exp("a", null, { specifier: "./b", imported: "*" }), exp("b", null, { specifier: "./a", imported: "*" })],
      symbols: [],
    });
    expect(r.imports).toEqual([]);
    expect(r.unresolved["no-export"] + r.unresolved.cycle).toBe(1);
  });

  test("a wrapped default export resolves only to a symbol of its own file", () => {
    const r = resolveTsModules({
      files: [{ id: "c", path: "c.tsx" }, { id: "d", path: "d.tsx" }, { id: "u", path: "u.ts" }],
      imports: [
        { fileId: "c", local: "Imported", imported: "default", specifier: "./d" },
        { fileId: "u", local: "C", imported: "default", specifier: "./c" },
      ],
      exports: [exp("c", "default", { local: "Imported", wrapped: true }), exp("d", "default", { local: "D" })],
      symbols: [{ fileId: "d", id: "D", name: "D", kind: "function" }],
    });
    expect(r.imports.find((i) => i.name === "C")).toBeUndefined();
  });

  test("a value wins over a type of the same name", () => {
    const r = resolveTsModules({
      files: [{ id: "a", path: "a.ts" }, { id: "u", path: "u.ts" }],
      imports: [{ fileId: "u", local: "X", imported: "X", specifier: "./a" }],
      exports: [exp("a", "X", { local: "X" })],
      symbols: [{ fileId: "a", id: "0-type", name: "X", kind: "interface" }, { fileId: "a", id: "1-fn", name: "X", kind: "function" }],
    });
    expect(r.imports[0].target).toEqual({ symbolId: "1-fn" });
  });
});
