/**
 * The TypeScript compiler's language service as a caller oracle for a TypeScript repo
 * (used by build-ts-callers-fixture.ts). The program is every file yggdrasil's walker
 * indexes, with melosys-web's compiler options and no `node_modules`: package imports
 * stay unresolved, relative ones resolve.
 *
 * A caller is a `findReferences` hit in call position (`f()`, `A.b.f()`) or as a JSX
 * opening or self-closing tag (`<F />`, `<Nav.F>`), keyed by (file, owner). The owner
 * is the one yggdrasil stores (outermostCallableIndex over PR 1's symbols): inside the
 * innermost named, non-abstract class declaration around the hit, the outermost of a
 * named function declaration with a body (not a generator), a method, constructor or
 * accessor with an identifier name and a body (class, object literal or class
 * expression), a class-field arrow or function expression of a non-abstract class
 * declaration, or an arrow or (non-generator) function expression that is the direct
 * initializer of a module-level `const`/`let`/`var`; when no such callable inside that
 * class holds the hit, the next class out. The owner's name is its enclosing classes'
 * names and its own, joined by `.`, as in yggdrasil's qualified name after the module.
 */
import ts from "typescript";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { walkRepo } from "../src/indexer/file-walker.ts";

export const isTestFile = (path: string) => /\.(test|spec)\.[jt]sx?$/.test(path);

export interface OracleHit {
  file: string;
  line: number;
  /** null: module-level code or another place with no stored owner. */
  owner: string | null;
  ownerKind: OwnerKind | null;
  how: "call" | "jsx";
  /** The callee or tag as written: `f`, `Api.X.f`, `Nav.Alert`. */
  callee: string;
}

export type OwnerKind = "function" | "const-function" | "method" | "constructor" | "accessor" | "field-arrow";

export interface Oracle {
  service: ts.LanguageService;
  program: ts.Program;
  root: string;
  /** Repo-relative paths in the program. */
  files: string[];
  rel(fileName: string): string;
  /** Call and JSX hits among the references to the declaration name at `pos` of `file`. */
  callHits(file: string, pos: number): OracleHit[];
}

export async function createOracle(root: string): Promise<Oracle> {
  const discovered = await walkRepo(root, { languages: ["typescript", "tsx"] });
  const files = discovered.map((f) => f.relativePath);
  const abs = (p: string) => join(root, p);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    resolveJsonModule: true,
    noEmit: true,
    types: [],
    lib: ["lib.esnext.d.ts", "lib.dom.d.ts"],
  };
  const contents = new Map<string, string>();
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => files.map(abs),
    getScriptVersion: () => "1",
    getScriptSnapshot: (fileName) => {
      let text = contents.get(fileName);
      if (text === undefined) {
        try {
          text = readFileSync(fileName, "utf8");
        } catch {
          return undefined;
        }
        contents.set(fileName, text);
      }
      return ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => root,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  };
  const service = ts.createLanguageService(host, ts.createDocumentRegistry());
  const program = service.getProgram()!;
  const rel = (fileName: string) => (fileName.startsWith(root + "/") ? fileName.slice(root.length + 1) : fileName);

  const callHits = (file: string, pos: number): OracleHit[] => {
    const refs = service.findReferences(abs(file), pos) ?? [];
    const out: OracleHit[] = [];
    const seen = new Set<string>();
    for (const group of refs) {
      for (const ref of group.references) {
        if (ref.isDefinition) continue;
        const sf = program.getSourceFile(ref.fileName);
        if (!sf) continue;
        const hit = classify(sf, ref.textSpan.start);
        if (!hit) continue;
        const k = `${ref.fileName}:${ref.textSpan.start}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const owner = ownerAt(sf, ref.textSpan.start);
        out.push({
          file: rel(ref.fileName),
          line: sf.getLineAndCharacterOfPosition(ref.textSpan.start).line + 1,
          owner: owner?.name ?? null,
          ownerKind: owner?.kind ?? null,
          how: hit.how,
          callee: hit.callee,
        });
      }
    }
    return out;
  };

  return { service, program, root, files, rel, callHits };
}

function tokenAt(sf: ts.SourceFile, pos: number): ts.Node | undefined {
  const find = (n: ts.Node): ts.Node | undefined => {
    if (pos < n.getStart(sf) || pos >= n.getEnd()) return undefined;
    return ts.forEachChild(n, find) ?? n;
  };
  return find(sf);
}

/** `call` or `jsx`, with the callee, when the reference at `pos` is the callee or the tag name; else null. */
function classify(sf: ts.SourceFile, pos: number): { how: "call" | "jsx"; callee: string } | null {
  let node = tokenAt(sf, pos);
  if (!node || !(ts.isIdentifier(node) || ts.isPrivateIdentifier(node))) return null;
  // Climb while the reference is the last name of a member chain: `A.b.f` from `f`.
  while (node.parent && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) node = node.parent;
  while (node.parent && (ts.isNonNullExpression(node.parent) || ts.isParenthesizedExpression(node.parent))) node = node.parent;
  const p = node.parent;
  if (!p) return null;
  if (ts.isCallExpression(p) && p.expression === node) return { how: "call", callee: node.getText(sf) };
  if ((ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p)) && p.tagName === node) return { how: "jsx", callee: node.getText(sf) };
  return null;
}

interface Callable {
  start: number;
  end: number;
  name: string;
  kind: OwnerKind;
}

const storedClass = (n: ts.Node): n is ts.ClassDeclaration =>
  ts.isClassDeclaration(n) && !!n.name &&
  !(ts.getCombinedModifierFlags(n) & ts.ModifierFlags.Abstract);

function callableOf(n: ts.Node, sf: ts.SourceFile): Callable | null {
  const span = (node: ts.Node) => ({ start: node.getStart(sf), end: node.getEnd() });
  if (ts.isFunctionDeclaration(n) && n.name && n.body && !n.asteriskToken) {
    return { ...span(n), name: n.name.text, kind: "function" };
  }
  if ((ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)) && n.body && ts.isIdentifier(n.name)) {
    return { ...span(n), name: n.name.text, kind: ts.isMethodDeclaration(n) ? "method" : "accessor" };
  }
  if (ts.isConstructorDeclaration(n) && n.body) return { ...span(n), name: "constructor", kind: "constructor" };
  if (
    ts.isPropertyDeclaration(n) && n.initializer && storedClass(n.parent) &&
    (ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name)) &&
    (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
  ) {
    return { ...span(n), name: n.name.text, kind: "field-arrow" };
  }
  if (
    ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer &&
    (ts.isArrowFunction(n.initializer) || (ts.isFunctionExpression(n.initializer) && !n.initializer.asteriskToken)) &&
    ts.isVariableDeclarationList(n.parent) && ts.isVariableStatement(n.parent.parent) && ts.isSourceFile(n.parent.parent.parent)
  ) {
    return { ...span(n), name: n.name.text, kind: "const-function" };
  }
  return null;
}

/** The stored owner of a reference at `pos` (see the module comment). */
export function ownerAt(sf: ts.SourceFile, pos: number): { name: string; kind: OwnerKind } | null {
  const classes: ts.ClassDeclaration[] = [];
  const callables: { c: Callable; classPath: string[] }[] = [];
  const visit = (n: ts.Node, classPath: string[]) => {
    if (pos < n.getStart(sf) || pos >= n.getEnd()) return;
    let path = classPath;
    const c = callableOf(n, sf);
    if (c) callables.push({ c, classPath });
    if (storedClass(n)) {
      classes.push(n);
      path = [...classPath, n.name!.text];
    }
    ts.forEachChild(n, (child) => visit(child, path));
  };
  visit(sf, []);
  const starts = [...classes.map((c) => c.getStart(sf)).sort((a, b) => b - a), -1];
  for (const containerStart of starts) {
    let best: (typeof callables)[number] | null = null;
    for (const x of callables) {
      if (x.c.start <= containerStart) continue;
      if (!best || x.c.start < best.c.start) best = x;
    }
    if (best) return { name: [...best.classPath, best.c.name].join("."), kind: best.c.kind };
  }
  return null;
}
