import { describe, test, expect } from "bun:test";
import { initParser, loadLanguage, parseSource } from "../src/indexer/parser.ts";
import { tsModuleBindings } from "../src/indexer/symbol-extractor.ts";
import { resolveRelativeSpecifier, resolveTsModules, MAX_REEXPORT_HOPS, type TsResolveInput } from "../src/indexer/import-resolver.ts";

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
  test("a trailing slash, '.', './', '..' and '../' name only a directory index", () => {
    const both = new Set(["src/foo.ts", "src/foo/index.ts", "src.ts", "src/index.ts", "src/a.ts"]);
    expect(resolveRelativeSpecifier("src/m.ts", "./foo/", both)).toBe("src/foo/index.ts");
    expect(resolveRelativeSpecifier("src/m.ts", ".", both)).toBe("src/index.ts");
    expect(resolveRelativeSpecifier("src/m.ts", "./", both)).toBe("src/index.ts");
    expect(resolveRelativeSpecifier("src/a/m.ts", "..", both)).toBe("src/index.ts");
    expect(resolveRelativeSpecifier("src/a/m.ts", "../", both)).toBe("src/index.ts");
    const filesOnly = new Set(["src/foo.ts", "src.ts"]);
    expect(resolveRelativeSpecifier("src/m.ts", "./foo/", filesOnly)).toBeNull();
    expect(resolveRelativeSpecifier("src/m.ts", ".", filesOnly)).toBeNull();
    expect(resolveRelativeSpecifier("src/m.ts", "./", filesOnly)).toBeNull();
    expect(resolveRelativeSpecifier("src/a/m.ts", "..", filesOnly)).toBeNull();
    expect(resolveRelativeSpecifier("src/a/m.ts", "../", filesOnly)).toBeNull();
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
        symbols: [{ fileId: `f${n}`, id: "sym", name: "x", kind: "function", line: 1 }],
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
      symbols: [{ fileId: "d", id: "D", name: "D", kind: "function", line: 1 }],
    });
    expect(r.imports.find((i) => i.name === "C")).toBeUndefined();
  });

  test("a value wins over a type of the same name", () => {
    const r = resolveTsModules({
      files: [{ id: "a", path: "a.ts" }, { id: "u", path: "u.ts" }],
      imports: [{ fileId: "u", local: "X", imported: "X", specifier: "./a" }],
      exports: [exp("a", "X", { local: "X" })],
      symbols: [{ fileId: "a", id: "0-type", name: "X", kind: "interface", line: 1 }, { fileId: "a", id: "1-fn", name: "X", kind: "function", line: 2 }],
    });
    expect(r.imports[0].target).toEqual({ symbolId: "1-fn" });
  });

  // A barrel `b.ts` with `export * from "./s1"; export * from "./s2";` and an importer `u.ts`.
  const barrel = (s1: { exports: ReturnType<typeof exp>[]; symbols: TsResolveInput["symbols"] }, s2: typeof s1, extra: ReturnType<typeof exp>[] = []) =>
    resolveTsModules({
      files: [{ id: "b", path: "b.ts" }, { id: "s1", path: "s1.ts" }, { id: "s2", path: "s2.ts" }, { id: "c", path: "c.ts" }, { id: "u", path: "u.ts" }],
      imports: [{ fileId: "u", local: "X", imported: "X", specifier: "./b" }],
      exports: [exp("b", null, { specifier: "./s1", imported: "*" }), exp("b", null, { specifier: "./s2", imported: "*" }), ...extra, ...s1.exports, ...s2.exports],
      symbols: [...s1.symbols, ...s2.symbols],
    });
  const fnX = (fileId: string) => ({ exports: [exp(fileId, "X", { local: "X" })], symbols: [{ fileId, id: `${fileId}-X`, name: "X", kind: "function", line: 1 }] });

  test("a name two export * sources both export is ambiguous: neither imported nor re-exported", () => {
    const r = barrel(fnX("s1"), fnX("s2"));
    expect(r.imports).toEqual([]);
    expect(r.unresolved.ambiguous).toBe(1);
    expect(r.exports.filter((e) => e.fileId === "b")).toEqual([]);
  });

  test("an export * source that exports the name without a stored symbol still provides it", () => {
    const constX = { exports: [exp("s1", "X", { local: "X" })], symbols: [] };
    const both = barrel(constX, fnX("s2"));
    expect(both.imports).toEqual([]);
    expect(both.unresolved.ambiguous).toBe(1);
    const only = barrel(constX, { exports: [], symbols: [{ fileId: "s2", id: "s2-X", name: "X", kind: "function", line: 1 }] });
    expect(only.imports).toEqual([]);
    expect(only.unresolved["no-symbol"]).toBe(1);
  });

  test("two export * sources re-exporting the same binding are not ambiguous", () => {
    const viaC = (fileId: string) => ({ exports: [exp(fileId, "X", { specifier: "./c", imported: "X" })], symbols: [] });
    const withC = resolveTsModules({
      files: [{ id: "b", path: "b.ts" }, { id: "s1", path: "s1.ts" }, { id: "s2", path: "s2.ts" }, { id: "c", path: "c.ts" }, { id: "u", path: "u.ts" }],
      imports: [{ fileId: "u", local: "X", imported: "X", specifier: "./b" }],
      exports: [exp("b", null, { specifier: "./s1", imported: "*" }), exp("b", null, { specifier: "./s2", imported: "*" }),
        exp("c", "X", { local: "X" }), ...viaC("s1").exports, ...viaC("s2").exports],
      symbols: [{ fileId: "c", id: "c-X", name: "X", kind: "function", line: 1 }],
    });
    expect(withC.imports).toEqual([{ fileId: "u", name: "X", target: { symbolId: "c-X" } }]);
    expect(withC.unresolved.ambiguous).toBe(0);
  });

  test("a local export wins over export * sources; ambiguity passes through a further export *", () => {
    const local = barrel(fnX("s1"), fnX("s2"), [exp("b", "X", { local: "X" })]);
    expect(local.imports).toEqual([]); // b's own X has no symbol: no-symbol, not s1's or s2's
    expect(local.unresolved["no-symbol"]).toBe(1);
    const nested = resolveTsModules({
      files: [{ id: "b", path: "b.ts" }, { id: "s1", path: "s1.ts" }, { id: "s2", path: "s2.ts" }, { id: "top", path: "top.ts" }, { id: "s3", path: "s3.ts" }, { id: "u", path: "u.ts" }],
      imports: [{ fileId: "u", local: "X", imported: "X", specifier: "./top" }],
      exports: [exp("b", null, { specifier: "./s1", imported: "*" }), exp("b", null, { specifier: "./s2", imported: "*" }),
        exp("top", null, { specifier: "./b", imported: "*" }), exp("top", null, { specifier: "./s3", imported: "*" }),
        ...fnX("s1").exports, ...fnX("s2").exports, ...fnX("s3").exports],
      symbols: [...fnX("s1").symbols, ...fnX("s2").symbols, ...fnX("s3").symbols],
    });
    expect(nested.imports).toEqual([]);
    expect(nested.unresolved.ambiguous).toBe(1);
  });

  test("a member kind (a parentless abstract-class method) is never a bind target", () => {
    const run = (symbols: TsResolveInput["symbols"]) => resolveTsModules({
      files: [{ id: "a", path: "a.ts" }, { id: "u", path: "u.ts" }],
      imports: [{ fileId: "u", local: "foo", imported: "foo", specifier: "./a" }],
      exports: [exp("a", "foo", { local: "foo" })],
      symbols,
    });
    const withFn = run([{ fileId: "a", id: "0-method", name: "foo", kind: "method", line: 1 }, { fileId: "a", id: "1-fn", name: "foo", kind: "function", line: 3 }]);
    expect(withFn.imports).toEqual([{ fileId: "u", name: "foo", target: { symbolId: "1-fn" } }]);
    const methodOnly = run([{ fileId: "a", id: "0-method", name: "foo", kind: "method", line: 1 }]);
    expect(methodOnly.imports).toEqual([]);
    expect(methodOnly.unresolved["no-symbol"]).toBe(1);
  });

  test("among declarations of one rank the first in the file wins, whatever the ids", () => {
    const r = resolveTsModules({
      files: [{ id: "a", path: "a.ts" }, { id: "u", path: "u.ts" }],
      imports: [{ fileId: "u", local: "I", imported: "I", specifier: "./a" }],
      exports: [exp("a", "I", { local: "I" })],
      symbols: [{ fileId: "a", id: "z-first", name: "I", kind: "interface", line: 1 }, { fileId: "a", id: "a-second", name: "I", kind: "interface", line: 9 }],
    });
    expect(r.imports[0].target).toEqual({ symbolId: "z-first" });
  });
});

describe("resolveTsModules: export * sources that export the name", () => {
  const exp = (fileId: string, exported: string | null, rest: { local?: string; specifier?: string; imported?: string }) =>
    ({ fileId, exported, local: rest.local ?? null, specifier: rest.specifier ?? null, imported: rest.imported ?? null, wrapped: false });
  const star = (fileId: string, specifier: string) => exp(fileId, null, { specifier, imported: "*" });
  const fileIds = (...ids: string[]) => ids.map((id) => ({ id, path: `${id}.ts` }));

  // b.ts = `export * from "./s1"; export * from "./s2"`, s2.ts = `export function X`, u.ts imports X from b.
  const s1Variants: Record<string, { exports: ReturnType<typeof exp>[]; imports: TsResolveInput["imports"] }> = {
    'export { X } from "react"': { exports: [exp("s1", "X", { specifier: "react", imported: "X" })], imports: [] },
    'import { X } from "lodash"; export { X }': { exports: [exp("s1", "X", { local: "X" })], imports: [{ fileId: "s1", local: "X", imported: "X", specifier: "lodash" }] },
    'export { X } from "./missing"': { exports: [exp("s1", "X", { specifier: "./missing", imported: "X" })], imports: [] },
    'export { X } from "./s1" (self-cycle)': { exports: [exp("s1", "X", { specifier: "./s1", imported: "X" })], imports: [] },
  };
  for (const [label, s1] of Object.entries(s1Variants)) {
    test(`an unresolvable s1 (${label}) still provides X: X never falls through to s2`, () => {
      const r = resolveTsModules({
        files: fileIds("b", "s1", "s2", "u"),
        imports: [{ fileId: "u", local: "X", imported: "X", specifier: "./b" }, ...s1.imports],
        exports: [star("b", "./s1"), star("b", "./s2"), ...s1.exports, exp("s2", "X", { local: "X" })],
        symbols: [{ fileId: "s2", id: "s2-X", name: "X", kind: "function", line: 1 }],
      });
      expect(r.imports.filter((i) => i.fileId === "u")).toEqual([]);
      expect(r.exports.filter((e) => e.fileId === "b")).toEqual([]);
    });
  }

  // Several star sources providing X: each reaches a target (T), stops at the hop limit (H)
  // or fails otherwise (F). Only all-T with one target binds; none-T gives s1's failure.
  // c.ts and d.ts each declare `export function X`; `long(from, to)` reaches `to`'s X
  // through 6 named re-exports, one past MAX_REEXPORT_HOPS.
  const long = (from: string, to: string) => {
    const chain = Array.from({ length: MAX_REEXPORT_HOPS }, (_, i) => `${from}m${i + 1}`);
    return { files: chain, exports: [from, ...chain].map((id, i, all) => exp(id, "X", { specifier: `./${all[i + 1] ?? to}`, imported: "X" })) };
  };
  const via = (from: string, specifier: string) => ({ files: [], exports: [exp(from, "X", { specifier, imported: "X" })] });
  const own = (from: string) => ({ files: [], exports: [exp(from, "X", { local: "X" })] });
  const rows: { label: string; s1: ReturnType<typeof long>; s2: ReturnType<typeof long>; bound: string | null; reason?: "ambiguous" | "package" }[] = [
    { label: "T + T, same target: bound", s1: via("s1", "./c"), s2: via("s2", "./c"), bound: "c-X" },
    { label: "T + T, different targets: ambiguous", s1: via("s1", "./c"), s2: via("s2", "./d"), bound: null, reason: "ambiguous" },
    { label: "H to a different symbol + T: ambiguous", s1: long("s1", "d"), s2: own("s2"), bound: null, reason: "ambiguous" },
    { label: "T + H to the same symbol: ambiguous", s1: via("s1", "./c"), s2: long("s2", "c"), bound: null, reason: "ambiguous" },
    { label: "F + T: ambiguous", s1: via("s1", "react"), s2: own("s2"), bound: null, reason: "ambiguous" },
    { label: "F + F: s1's failure, no crash", s1: via("s1", "react"), s2: via("s2", "./nope"), bound: null, reason: "package" },
  ];
  for (const row of rows) {
    test(`several providers: ${row.label}`, () => {
      const r = resolveTsModules({
        files: fileIds("b", "s1", "s2", "c", "d", "u", ...row.s1.files, ...row.s2.files),
        imports: [{ fileId: "u", local: "X", imported: "X", specifier: "./b" }],
        exports: [star("b", "./s1"), star("b", "./s2"), ...row.s1.exports, ...row.s2.exports, exp("c", "X", { local: "X" }), exp("d", "X", { local: "X" })],
        symbols: ["s2", "c", "d"].map((fileId) => ({ fileId, id: `${fileId}-X`, name: "X", kind: "function", line: 1 })),
      });
      expect(r.imports.filter((i) => i.fileId === "u")).toEqual(row.bound ? [{ fileId: "u", name: "X", target: { symbolId: row.bound } }] : []);
      expect(r.unresolved.ambiguous).toBe(row.reason === "ambiguous" ? 1 : 0);
      if (row.reason === "package") expect(r.unresolved.package).toBe(1);
      expect(r.unresolved["file-not-found"]).toBe(0);
    });
  }
});
