import { Query, type Language } from "web-tree-sitter";
import type { SupportedLanguage } from "./parser.ts";
import type { SymbolInsert } from "../db/symbols.ts";
import { nodeText, findNamedChild } from "./ast-utils.ts";
import { canonicalType } from "./overloads.ts";
import { misparsedKotlinLambdas, type MisparsedLambda } from "./kotlin-delegation.ts";
import type { Node as SyntaxNode } from "web-tree-sitter";

export type SymbolKind = "class" | "interface" | "enum" | "method" | "function" |
  "constructor" | "object" | "field" | "property" | "type" | "unknown";

export const CONTAINER_KINDS: ReadonlySet<string> = new Set(["class", "interface", "enum", "object"]);

const TS_QUERY = `
    (import_statement) @import
    (class_declaration name: (type_identifier) @name) @class
    (interface_declaration name: (type_identifier) @name) @interface
    (function_declaration name: (identifier) @name) @function
    (method_definition name: (property_identifier) @name) @method
    (type_alias_declaration name: (type_identifier) @name) @type_alias
    (enum_declaration name: (identifier) @name) @enum
    (variable_declarator name: (identifier) @name value: [(arrow_function) (function_expression)]) @const_function
    (public_field_definition
      name: [(property_identifier) (private_property_identifier)] @name
      value: [(arrow_function) (function_expression)]) @field_method
`;

/**
 * A TypeScript file's module name, its `package_name`: the path from the repo root with
 * the extension stripped and every other `.` replaced by `_`, so a qualified name
 * `module.name` splits on `.` like a Java one (`src/x/foo.test.ts` → `src/x/foo_test`).
 */
export function tsModuleName(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  const dot = relativePath.lastIndexOf(".");
  const stem = dot > slash + 1 ? relativePath.slice(0, dot) : relativePath;
  return stem.replaceAll(".", "_");
}

const QUERIES: Record<SupportedLanguage, string> = {
  java: `
    (package_declaration) @package
    (import_declaration) @import
    (class_declaration name: (identifier) @name) @class
    (interface_declaration name: (identifier) @name) @interface
    (enum_declaration name: (identifier) @name) @enum
    (record_declaration name: (identifier) @name) @class
    (method_declaration name: (identifier) @name) @method
    (constructor_declaration name: (identifier) @name) @constructor
    (field_declaration) @field
  `,
  kotlin: `
    (package_header) @package
    (import) @import
    (class_declaration name: (identifier) @name) @class
    (object_declaration name: (identifier) @name) @object
    (function_declaration name: (identifier) @name) @function
    (property_declaration (variable_declaration (identifier) @name)) @property
  `,
  typescript: TS_QUERY,
  tsx: TS_QUERY,
};

const queryCache: Partial<Record<SupportedLanguage, Query>> = {};

function getQuery(lang: SupportedLanguage, language: Language): Query {
  if (!queryCache[lang]) {
    queryCache[lang] = new Query(language, QUERIES[lang]);
  }
  return queryCache[lang]!;
}

export interface ExtractedSymbol {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  /** Declaration node's start/end offsets in the parsed source; call-site ownership compares them. */
  startIndex: number;
  endIndex: number;
  signature: string | null;
  docComment: string | null;
  visibility: string | null;
  isStatic: boolean;
  /** For building qualified names — parent symbol index in the same extraction batch */
  parentIndex: number | null;
  /**
   * A Kotlin property's type or a method's return type, normalized (see
   * normalizeTypeName). Java fields are not symbols.
   */
  declaredType: string | null;
  /** Callables only: parameters without a default; all parameters, null for a vararg. */
  minParams: number | null;
  maxParams: number | null;
  /**
   * Callables only, one entry per parameter: canonical simple type (see canonicalType),
   * null for a type parameter, array, function type or vararg; and the parameter name.
   */
  paramTypes: (string | null)[] | null;
  paramNames: (string | null)[] | null;
  /** Kotlin extension function: the receiver type, normalized. */
  extensionReceiver: string | null;
  /** Callables only, per parameter: see ci_symbols.param_type_vars. */
  paramTypeVars: (string | null)[] | null;
  /** Classes only: own type parameter names, in order. */
  typeParams: string[] | null;
  /**
   * Declared inside a callable, initializer, lambda, object literal or anonymous class
   * body rather than directly in its parent container (or at top level).
   */
  isLocal: boolean;
}

export interface ExtractedImport {
  importPath: string;
  alias: string | null;
  isWildcard: boolean;
}

/**
 * One binding a TypeScript `import` creates: `local` names it in the importing file;
 * `imported` is the name in the target module (`default`, a named export, or `*` for a
 * namespace import); `specifier` is the module string as written.
 */
export interface TsImport {
  local: string;
  imported: string;
  specifier: string;
  line: number;
}

/**
 * One name a TypeScript module exports (`exported`; null for `export * from`). It is
 * either a binding of the file (`local`: a declaration, `export { X }`, `export default X`,
 * or `X` in a default export `hoc(X)` / `hoc(…)(X)`, then `wrapped`), or a name of another
 * module (`specifier` + `imported`, `*` for `export * as X from`). Both null for an
 * anonymous default export.
 */
export interface TsExport {
  exported: string | null;
  local: string | null;
  specifier: string | null;
  imported: string | null;
  wrapped: boolean;
  line: number;
}

export interface ExtractionResult {
  packageName: string | null;
  symbols: ExtractedSymbol[];
  imports: ExtractedImport[];
  /** TypeScript/JavaScript files only; empty for Java and Kotlin. */
  tsImports?: TsImport[];
  tsExports?: TsExport[];
}

/**
 * Extract symbols and imports from a parsed tree. `relativePath` (from the repo root)
 * names a TypeScript file's module (see tsModuleName); without it a TypeScript file has
 * no package.
 */
export function extractSymbols(
  source: string,
  tree: ReturnType<import("web-tree-sitter").Parser["parse"]>,
  lang: SupportedLanguage,
  language: Language,
  relativePath?: string,
): ExtractionResult {
  const query = getQuery(lang, language);
  const matches = query.matches(tree.rootNode);

  let packageName: string | null =
    (lang === "typescript" || lang === "tsx") && relativePath !== undefined ? tsModuleName(relativePath) : null;
  const symbols: ExtractedSymbol[] = [];
  const nodes: SyntaxNode[] = [];
  const imports: ExtractedImport[] = [];

  for (const match of matches) {
    // Use a Map to avoid prototype chain issues with capture names like "constructor"
    const captures = new Map<string, SyntaxNode>();
    for (const c of match.captures) {
      captures.set(c.name, c.node);
    }

    let patternNode = captures.get("class") ?? captures.get("interface") ?? captures.get("enum") ??
      captures.get("method") ?? captures.get("function") ?? captures.get("constructor") ??
      captures.get("object") ?? captures.get("field") ?? captures.get("property") ??
      captures.get("type_alias") ?? captures.get("field_method");
    const constFunction = captures.get("const_function");
    if (constFunction) {
      const decl = topLevelDeclaration(constFunction);
      if (!decl) continue;
      // The whole `const x = …` statement when it declares only x, for its signature.
      patternNode = decl.namedChildren.filter((c) => c?.type === "variable_declarator").length === 1 ? decl : constFunction;
    }
    const fieldMethod = captures.get("field_method");
    if (fieldMethod && !inStoredClassDeclaration(fieldMethod)) continue;
    const nameNode = captures.get("name");

    // Package declarations
    if (captures.has("package")) {
      const pkgNode = captures.get("package")!;
      const pkgText = nodeText(pkgNode, source);
      packageName = pkgText
        .replace(/^package\s+/, "")
        .replace(/;?\s*$/, "")
        .trim();
      continue;
    }

    // Import declarations
    if (captures.has("import")) {
      const impNode = captures.get("import")!;
      if (lang === "kotlin") {
        imports.push(kotlinImport(impNode, source));
        continue;
      }
      const importText = nodeText(impNode, source);
      const isWildcard = importText.includes(".*") || importText.includes("* as");
      const importPath = importText
        .replace(/^import\s+(static\s+)?/, "")
        .replace(/;\s*$/, "")
        .replace(/\.\*$/, "")
        .trim();
      imports.push({ importPath, alias: null, isWildcard });
      continue;
    }

    // Symbol declarations
    if (patternNode && nameNode) {
      const kind = getSymbolKind(match);
      const signature = extractSignature(source, patternNode);
      const docComment = extractDocComment(source, patternNode);
      const visibility = extractVisibility(patternNode, lang, source);
      const name = nodeText(nameNode, source);
      const shape = declarationShape(patternNode, lang, source);

      symbols.push({
        name,
        kind,
        startLine: patternNode.startPosition.row + 1,
        endLine: patternNode.endPosition.row + 1,
        startIndex: patternNode.startIndex,
        endIndex: patternNode.endIndex,
        signature,
        docComment,
        visibility,
        isStatic: checkStatic(patternNode),
        parentIndex: null, // resolved in a second pass
        isLocal: false,
        ...shape,
      });
      nodes.push(patternNode);
    }
  }

  // Parent = tightest enclosing container by source range; lines tie when two
  // declarations share one, which nested every one-line class inside its own child.
  for (let i = 0; i < symbols.length; i++) {
    const sym = symbols[i];
    for (let j = 0; j < symbols.length; j++) {
      if (i === j) continue;
      const candidate = symbols[j];
      if (
        CONTAINER_KINDS.has(candidate.kind) &&
        sym.startIndex >= candidate.startIndex &&
        sym.endIndex <= candidate.endIndex &&
        (sym.parentIndex === null || candidate.startIndex >= symbols[sym.parentIndex].startIndex)
      ) {
        sym.parentIndex = j;
      }
    }
  }

  const misparsed = lang === "kotlin" ? misparsedKotlinLambdas(tree!.rootNode, source) : new Map<number, MisparsedLambda>();
  for (let i = 0; i < symbols.length; i++) {
    const parent = symbols[i].parentIndex === null ? null : symbols[symbols[i].parentIndex!];
    const scope = enclosingScope(nodes[i], parent, misparsed);
    symbols[i].isLocal = scope.local;
    if (scope.companion) symbols[i].isStatic = true;
  }

  const ts = lang === "typescript" || lang === "tsx" ? tsModuleBindings(tree!.rootNode, source) : { imports: [], exports: [] };
  return { packageName, symbols, imports, tsImports: ts.imports, tsExports: ts.exports };
}

/** The string inside a `source:` node (`"./x"` → `./x`). */
function stringValue(node: SyntaxNode | null, source: string): string | null {
  if (node?.type !== "string") return null;
  const fragment = findNamedChild(node, "string_fragment");
  return fragment ? nodeText(fragment, source) : "";
}

/** The declared names of an exported declaration: one, or each plain identifier of a `const a = …, b = …`. */
function declaredNames(decl: SyntaxNode, source: string): string[] {
  if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
    return decl.namedChildren
      .filter((c): c is SyntaxNode => c?.type === "variable_declarator")
      .map((d) => d.childForFieldName("name"))
      .filter((n): n is SyntaxNode => n?.type === "identifier")
      .map((n) => nodeText(n, source));
  }
  const name = decl.childForFieldName("name");
  return name && (name.type === "identifier" || name.type === "type_identifier") ? [nodeText(name, source)] : [];
}

/** `X` in a default export `hoc(X)`, `hoc(…)(X)` or `a(b(X))`: a call with one identifier argument, unwrapped. */
function hocWrapped(value: SyntaxNode, source: string, depth = 0): string | null {
  if (value.type !== "call_expression" || depth > 4) return null;
  const args = value.childForFieldName("arguments")?.namedChildren.filter((c): c is SyntaxNode => c !== null && c.type !== "comment") ?? [];
  if (args.length !== 1) return null;
  if (args[0].type === "identifier") return nodeText(args[0], source);
  return hocWrapped(args[0], source, depth + 1);
}

/**
 * Every import binding and export of a TypeScript/JavaScript module, read from its
 * top-level statements. Side-effect imports, `import x = require()`, `export =` and
 * imports/exports inside `declare module` blocks are not read.
 */
export function tsModuleBindings(root: SyntaxNode, source: string): { imports: TsImport[]; exports: TsExport[] } {
  const imports: TsImport[] = [];
  const exports: TsExport[] = [];
  for (const stmt of root.namedChildren) {
    if (!stmt) continue;
    const line = stmt.startPosition.row + 1;
    const specifier = stringValue(stmt.childForFieldName("source"), source);
    if (stmt.type === "import_statement") {
      const clause = findNamedChild(stmt, "import_clause");
      if (!clause || specifier === null) continue;
      for (const part of clause.namedChildren) {
        if (part?.type === "identifier") {
          imports.push({ local: nodeText(part, source), imported: "default", specifier, line });
        } else if (part?.type === "namespace_import") {
          const id = findNamedChild(part, "identifier");
          if (id) imports.push({ local: nodeText(id, source), imported: "*", specifier, line });
        } else if (part?.type === "named_imports") {
          for (const spec of part.namedChildren) {
            if (spec?.type !== "import_specifier") continue;
            const name = spec.childForFieldName("name");
            const alias = spec.childForFieldName("alias");
            if (!name) continue;
            const imported = name.type === "string" ? stringValue(name, source) ?? "" : nodeText(name, source);
            imports.push({ local: nodeText(alias ?? name, source), imported, specifier, line });
          }
        }
      }
      continue;
    }
    if (stmt.type !== "export_statement") continue;
    const isDefault = stmt.children.some((c) => c?.type === "default");
    const declaration = stmt.childForFieldName("declaration");
    const value = stmt.childForFieldName("value");
    const clause = findNamedChild(stmt, "export_clause");
    const namespace = findNamedChild(stmt, "namespace_export");
    const base = { local: null, specifier: null, imported: null, wrapped: false, line };
    if (declaration) {
      const names = declaredNames(declaration, source);
      if (isDefault) exports.push({ ...base, exported: "default", local: names[0] ?? null });
      else for (const name of names) exports.push({ ...base, exported: name, local: name });
    } else if (isDefault && value) {
      if (value.type === "identifier") exports.push({ ...base, exported: "default", local: nodeText(value, source) });
      else {
        const wrapped = hocWrapped(value, source);
        exports.push({ ...base, exported: "default", local: wrapped, wrapped: wrapped !== null });
      }
    } else if (clause) {
      for (const spec of clause.namedChildren) {
        if (spec?.type !== "export_specifier") continue;
        const nameNode = spec.childForFieldName("name");
        const aliasNode = spec.childForFieldName("alias");
        if (!nameNode) continue;
        const name = nameNode.type === "string" ? stringValue(nameNode, source) ?? "" : nodeText(nameNode, source);
        const exported = aliasNode ? (aliasNode.type === "string" ? stringValue(aliasNode, source) ?? "" : nodeText(aliasNode, source)) : name;
        if (specifier !== null) exports.push({ ...base, exported, specifier, imported: name });
        else exports.push({ ...base, exported, local: name });
      }
    } else if (namespace && specifier !== null) {
      const id = findNamedChild(namespace, "identifier") ?? findNamedChild(namespace, "string");
      if (id) exports.push({ ...base, exported: id.type === "string" ? stringValue(id, source) ?? "" : nodeText(id, source), specifier, imported: "*" });
    } else if (specifier !== null && stmt.children.some((c) => c?.type === "*")) {
      exports.push({ ...base, exported: null, specifier, imported: "*" });
    }
  }
  return { imports, exports };
}

/**
 * The `const`/`let`/`var` statement holding `declarator` when it sits at module top
 * level (directly or under `export`); null for one nested in a function or block, whose
 * calls belong to the enclosing function.
 */
function topLevelDeclaration(declarator: SyntaxNode): SyntaxNode | null {
  const decl = declarator.parent;
  if (decl?.type !== "lexical_declaration" && decl?.type !== "variable_declaration") return null;
  const up = decl.parent?.type === "export_statement" ? decl.parent.parent : decl.parent;
  return up?.type === "program" ? decl : null;
}

/** Nodes between a declaration and its container that make the declaration local. */
const LOCAL_SCOPES: ReadonlySet<string> = new Set([
  // Kotlin
  "function_declaration", "secondary_constructor", "anonymous_initializer", "lambda_literal",
  "anonymous_function", "object_literal", "getter", "setter",
  // Java
  "method_declaration", "constructor_declaration", "lambda_expression", "object_creation_expression",
  "static_initializer", "block",
  // TypeScript (and function_declaration above); `object` is an object literal
  "arrow_function", "function_expression", "generator_function", "generator_function_declaration",
  "method_definition", "class_static_block", "object",
]);

/**
 * A TypeScript class field's class is a `class_declaration` (stored as a symbol, local or
 * not), so the field is stored as that class's method; a field of a class expression, an
 * anonymous `export default class` or an `abstract class` would have no parent and is not stored.
 */
function inStoredClassDeclaration(field: SyntaxNode): boolean {
  const cls = field.parent?.type === "class_body" ? field.parent.parent : null;
  return cls?.type === "class_declaration";
}

/**
 * Whether anything between `node` and its parent container's node (or the root) makes the
 * declaration local (see LOCAL_SCOPES), and whether it sits in a Kotlin companion object.
 * A Java class body's instance initializer is a `block`. A Kotlin class body or companion
 * the grammar misparsed as a lambda (see misparsedKotlinLambdas) is not a local scope.
 */
function enclosingScope(
  node: SyntaxNode,
  parent: ExtractedSymbol | null,
  misparsed: Map<number, MisparsedLambda>,
): { local: boolean; companion: boolean } {
  let local = false;
  let companion = false;
  for (let n = node.parent; n; n = n.parent) {
    if (parent && n.startIndex === parent.startIndex && n.endIndex === parent.endIndex) break;
    const kind = misparsed.get(n.id)?.kind;
    if (kind === "companion") companion = true;
    else if (LOCAL_SCOPES.has(n.type) && kind !== "body") local = true;
    if (n.type === "companion_object") companion = true;
  }
  return { local, companion };
}

/** `import a.b.C`, `import a.b.*`, `import a.b.C as D`, read from the AST. */
function kotlinImport(node: SyntaxNode, source: string): ExtractedImport {
  const children = node.children;
  const path = findNamedChild(node, "qualified_identifier") ?? findNamedChild(node, "identifier");
  const asAt = children.findIndex((c: SyntaxNode) => c.type === "as");
  const aliasNode = asAt >= 0 ? children.slice(asAt + 1).find((c: SyntaxNode) => c.type === "identifier") : undefined;
  return {
    importPath: path ? nodeText(path, source) : "",
    alias: aliasNode ? nodeText(aliasNode, source) : null,
    isWildcard: children.some((c: SyntaxNode) => c.type === "*"),
  };
}

const TYPE_PATH = /^[\p{L}_$][\p{L}\p{M}\p{N}\p{Pc}\p{Sc}]*(\.[\p{L}_$][\p{L}\p{M}\p{N}\p{Pc}\p{Sc}]*)*$/u;

/**
 * A type as written → the identifier path a class lookup can match: generic arguments,
 * nullable `?` and whitespace removed. Null for anything else (function types, arrays).
 */
export function normalizeTypeName(text: string | null | undefined): string | null {
  if (!text) return null;
  let out = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "<") depth++;
    else if (ch === ">" && text[i - 1] !== "-") depth--;
    else if (depth === 0) out += ch;
  }
  out = out.replace(/[?\s]/g, "");
  return TYPE_PATH.test(out) ? out : null;
}

const KOTLIN_TYPE_NODES: ReadonlySet<string> = new Set(["user_type", "nullable_type", "function_type", "parenthesized_type", "non_nullable_type"]);

/**
 * Kotlin `val x: T` → T; `val x = Foo(…)` → Foo (an uppercase callee is a constructor
 * call); `val x = mockk<Foo>()` → Foo; `val x = "…"` (or another literal) → the literal's type.
 */
export function kotlinVariableType(decl: SyntaxNode, value: SyntaxNode | null | undefined, source: string): string | null {
  const typeNode = decl.namedChildren.find((c: SyntaxNode) => KOTLIN_TYPE_NODES.has(c.type));
  if (typeNode) return normalizeTypeName(nodeText(typeNode, source));
  const literal = value ? kotlinLiteralType(value, source) : null;
  if (literal) return literal;
  if (value?.type === "call_expression") {
    const callee = value.namedChild(0);
    if (callee?.type === "identifier" && /^\p{Lu}/u.test(nodeText(callee, source))) return nodeText(callee, source);
    // mockk<T>(), spyk<T>(…), mock<T>() (mockito-kotlin): T.
    if (callee?.type === "identifier" && MOCK_FACTORIES.has(nodeText(callee, source))) {
      const args = findNamedChild(value, "type_arguments")?.namedChildren.filter((c) => c !== null) ?? [];
      return args.length === 1 ? normalizeTypeName(nodeText(args[0]!, source)) : null;
    }
  }
  // The grammar misparses `spyk<Foo>(Foo())` (one parenthesized argument) as `spyk < Foo > (…)`.
  if (value?.type === "binary_expression") {
    const m = /^(\p{L}+)\s*<\s*([\p{L}_][\p{L}\p{N}_.]*)\s*>\s*\(/u.exec(nodeText(value, source));
    if (m && MOCK_FACTORIES.has(m[1])) return m[2];
  }
  return null;
}

const MOCK_FACTORIES: ReadonlySet<string> = new Set(["mockk", "spyk", "mock", "spy"]);

/** Kotlin integer literal: Long with an L suffix or out of Int range; unsigned (hex too) is UInt/ULong. */
export function kotlinIntegerLiteralType(text: string): "Int" | "Long" | "UInt" | "ULong" {
  const long = /[lL]$/.test(text);
  let value = 0n;
  try {
    value = BigInt(text.replace(/[uUlL_]/g, ""));
  } catch { /* not a plain integer: keep the suffix's type */ }
  if (/[uU][lL]?$/.test(text)) return long || value > 0xFFFFFFFFn ? "ULong" : "UInt";
  return long || value > 2147483647n ? "Long" : "Int";
}

function kotlinLiteralType(value: SyntaxNode, source: string): string | null {
  const text = nodeText(value, source);
  switch (value.type) {
    case "string_literal": return "String";
    case "character_literal": return "Char";
    case "number_literal": return kotlinIntegerLiteralType(text);
    case "float_literal": return /[fF]$/.test(text) ? "Float" : "Double";
    case "identifier": return text === "true" || text === "false" ? "Boolean" : null;
    default: return null;
  }
}

type DeclarationShape = Pick<
  ExtractedSymbol,
  "declaredType" | "minParams" | "maxParams" | "paramTypes" | "paramNames" | "extensionReceiver" | "paramTypeVars" | "typeParams"
>;

/** A declaration's own type parameters → their bounds (normalized; empty when unbounded). */
function ownTypeParams(node: SyntaxNode, source: string): Map<string, (string | null)[]> {
  const out = new Map<string, (string | null)[]>();
  const tps = node.childForFieldName("type_parameters") ?? findNamedChild(node, "type_parameters");
  for (const tp of tps?.namedChildren ?? []) {
    if (tp?.type !== "type_parameter") continue;
    const parts = tp.namedChildren.filter((c): c is SyntaxNode => c !== null && !/annotation|modifiers/.test(c.type));
    if (!parts[0]) continue;
    const bound = parts[1]?.type === "type_bound" ? parts[1].namedChildren.filter((c): c is SyntaxNode => c !== null) : parts.slice(1);
    out.set(nodeText(parts[0], source), bound.map((b) => normalizeTypeName(nodeText(b, source))));
  }
  return out;
}

/** Type parameters in scope at `node`, innermost first: whether the callable at `node` declares each, and its bounds. */
function typeParamsInScope(node: SyntaxNode, source: string): Map<string, { own: boolean; bounds: (string | null)[] }> {
  const out = new Map<string, { own: boolean; bounds: (string | null)[] }>();
  for (let n: SyntaxNode | null = node; n; n = n.parent) {
    for (const [name, bounds] of ownTypeParams(n, source)) {
      if (!out.has(name)) out.set(name, { own: n.id === node.id, bounds });
    }
  }
  return out;
}

/** A type parameter's single bound when it is a plain type, else null. */
function singleBound(bounds: (string | null)[], inScope: Map<string, unknown>): string | null {
  return bounds.length === 1 && bounds[0] !== null && !inScope.has(bounds[0]) ? bounds[0] : null;
}

/** A declared type, normalized; a type parameter reads as its single bound (null without one). */
function declaredTypeOf(normalized: string | null, inScope: Map<string, { own: boolean; bounds: (string | null)[] }>): string | null {
  if (normalized === null) return null;
  const tp = inScope.get(normalized);
  return tp ? singleBound(tp.bounds, inScope) : normalized;
}

/**
 * A parameter's declared type → [canonical simple name, type variable] (see
 * ci_symbols.param_types and param_type_vars). The callable's own type parameter reads as
 * its single bound, or '*' when unbounded; an enclosing class's type parameter keeps its
 * name, since the receiver's type arguments bind it.
 */
function paramShape(
  typeNode: SyntaxNode | null | undefined,
  inScope: Map<string, { own: boolean; bounds: (string | null)[] }>,
  source: string,
): [string | null, string | null] {
  const normalized = typeNode ? normalizeTypeName(nodeText(typeNode, source)) : null;
  if (normalized === null) return [null, null];
  const tp = inScope.get(normalized);
  if (!tp) return [canonicalType(normalized), null];
  if (!tp.own) return [null, normalized];
  if (tp.bounds.length === 0) return [null, "*"];
  const bound = singleBound(tp.bounds, inScope);
  return [bound === null ? null : canonicalType(bound), null];
}

function declarationShape(node: SyntaxNode, lang: SupportedLanguage, source: string): DeclarationShape {
  const none: DeclarationShape = {
    declaredType: null, minParams: null, maxParams: null, paramTypes: null, paramNames: null, extensionReceiver: null,
    paramTypeVars: null, typeParams: null,
  };
  if (CLASS_NODES.has(node.type)) {
    return { ...none, typeParams: [...ownTypeParams(node, source).keys()] };
  }
  if (lang === "java" && (node.type === "method_declaration" || node.type === "constructor_declaration")) {
    const inScope = typeParamsInScope(node, source);
    const params = node.childForFieldName("parameters");
    const paramTypes: (string | null)[] = [];
    const paramTypeVars: (string | null)[] = [];
    const paramNames: (string | null)[] = [];
    let vararg = false;
    for (const p of params?.namedChildren ?? []) {
      if (p?.type === "formal_parameter") {
        const [type, typeVar] = paramShape(p.childForFieldName("type"), inScope, source);
        paramTypes.push(type);
        paramTypeVars.push(typeVar);
        paramNames.push(nodeText(p.childForFieldName("name") ?? p, source));
      } else if (p?.type === "spread_parameter") {
        vararg = true;
        paramTypes.push(null);
        paramTypeVars.push(null);
        const name = findNamedChild(p, "variable_declarator")?.childForFieldName("name");
        paramNames.push(name ? nodeText(name, source) : null);
      }
    }
    const count = paramTypes.length - (vararg ? 1 : 0);
    const type = node.childForFieldName("type");
    return {
      ...none,
      declaredType: declaredTypeOf(type ? normalizeTypeName(nodeText(type, source)) : null, inScope),
      minParams: count,
      maxParams: vararg ? null : count,
      paramTypes,
      paramTypeVars,
      paramNames,
    };
  }
  if (lang === "kotlin" && node.type === "function_declaration") {
    const children = node.children.filter((c): c is SyntaxNode => c !== null);
    const paramsAt = children.findIndex((c) => c.type === "function_value_parameters");
    if (paramsAt < 0) return none;
    const inScope = typeParamsInScope(node, source);
    let min = 0;
    let max: number | null = 0;
    let varargNext = false;
    const paramTypes: (string | null)[] = [];
    const paramTypeVars: (string | null)[] = [];
    const paramNames: (string | null)[] = [];
    const params = children[paramsAt].children.filter((c): c is SyntaxNode => c !== null);
    for (let i = 0; i < params.length; i++) {
      const p = params[i];
      if (p.type === "parameter_modifiers") varargNext = nodeText(p, source).includes("vararg");
      if (p.type !== "parameter") continue;
      const vararg = varargNext || nodeText(p, source).startsWith("vararg");
      varargNext = false;
      paramNames.push(nodeText(p.namedChild(0) ?? p, source));
      const [type, typeVar] = vararg
        ? [null, null]
        : paramShape(p.namedChildren.find((c) => c !== null && KOTLIN_TYPE_NODES.has(c.type)), inScope, source);
      paramTypes.push(type);
      paramTypeVars.push(typeVar);
      if (vararg) max = null;
      else {
        if (max !== null) max++;
        if (params[i + 1]?.type !== "=") min++;
      }
    }
    const colon = children[paramsAt + 1]?.type === ":" ? children[paramsAt + 2] : undefined;
    // `fun Foo.name(…)`: the receiver type is the named node before the `.` before the name.
    const nameAt = children.findIndex((c) => c.id === node.childForFieldName("name")?.id);
    const receiver = nameAt >= 2 && children[nameAt - 1].type === "." ? children[nameAt - 2] : undefined;
    return {
      ...none,
      declaredType: declaredTypeOf(colon ? normalizeTypeName(nodeText(colon, source)) : null, inScope),
      minParams: min,
      maxParams: max,
      paramTypes,
      paramTypeVars,
      paramNames,
      extensionReceiver: receiver ? normalizeTypeName(nodeText(receiver, source)) : null,
    };
  }
  if (lang === "kotlin" && node.type === "property_declaration") {
    const decl = findNamedChild(node, "variable_declaration");
    const eq = node.children.findIndex((c) => c?.type === "=");
    const value = eq >= 0 ? node.children.slice(eq + 1).find((c) => c?.isNamed) : null;
    return { ...none, declaredType: declaredTypeOf(decl ? kotlinVariableType(decl, value, source) : null, typeParamsInScope(node, source)) };
  }
  return none;
}

const CLASS_NODES: ReadonlySet<string> = new Set(["class_declaration", "interface_declaration", "record_declaration"]);

const CAPTURE_TO_KIND: Record<string, SymbolKind> = {
  class: "class", interface: "interface", enum: "enum",
  method: "method", function: "function", constructor: "constructor",
  object: "object", field: "field", property: "property", type_alias: "type",
  const_function: "function", field_method: "method",
};

function getSymbolKind(match: ReturnType<Query["matches"]>[0]): SymbolKind {
  for (const capture of match.captures) {
    const kind = CAPTURE_TO_KIND[capture.name];
    if (kind) return kind;
  }
  return "unknown";
}

function extractSignature(source: string, node: SyntaxNode): string | null {
  // Get text from start of node to first { or = (declaration without body)
  // Use source substring as fallback — some tree-sitter WASM builds don't populate .text reliably
  const text = nodeText(node, source);
  if (!text) return null;
  const braceIdx = text.indexOf("{");
  const sig = braceIdx >= 0 ? text.slice(0, braceIdx).trim() : text.split("\n")[0].trim();
  return sig.length > 200 ? sig.slice(0, 200) + "..." : sig;
}

function extractDocComment(
  source: string,
  node: SyntaxNode,
): string | null {
  // Look for a comment node immediately before this node
  const prev = node.previousNamedSibling;
  if (prev && (prev.type === "comment" || prev.type === "block_comment" || prev.type === "multiline_comment")) {
    const text = nodeText(prev, source);
    if (text && (text.startsWith("/**") || text.startsWith("///"))) {
      return text
        .replace(/^\/\*\*\s*/, "")
        .replace(/\s*\*\/$/, "")
        .replace(/^\s*\*\s?/gm, "")
        .trim();
    }
  }
  return null;
}

/** From the modifiers node, so an annotation before the keyword does not hide it. */
function extractVisibility(node: SyntaxNode, lang: SupportedLanguage, source: string): string | null {
  const modifiers = findNamedChild(node, "modifiers");
  if (!modifiers) return null;
  if (lang === "kotlin") {
    const v = findNamedChild(modifiers, "visibility_modifier");
    return v ? nodeText(v, source).trim() : null;
  }
  for (const c of modifiers.children) {
    if (c && (c.type === "public" || c.type === "private" || c.type === "protected")) return c.type;
  }
  return null;
}

function checkStatic(node: SyntaxNode): boolean {
  if (node.type === "method_definition" || node.type === "public_field_definition") {
    return node.children.some((c) => c?.type === "static");
  }
  const modifiers = findNamedChild(node, "modifiers");
  if (modifiers) return (modifiers.text ?? "").includes("static");
  // Fallback: check the first line of the declaration text
  const firstLine = (node.text ?? "").split("\n")[0];
  return /\bstatic\b/.test(firstLine);
}

/** Build qualified names from extraction result and a package name. */
export function buildQualifiedNames(
  result: ExtractionResult,
): string[] {
  const prefix = result.packageName ? result.packageName + "." : "";
  const qualifiedNames: string[] = [];

  for (let i = 0; i < result.symbols.length; i++) {
    const sym = result.symbols[i];
    if (sym.parentIndex !== null) {
      qualifiedNames.push(qualifiedNames[sym.parentIndex] + "." + sym.name);
    } else {
      qualifiedNames.push(prefix + sym.name);
    }
  }

  return qualifiedNames;
}

/**
 * Map each symbol's in-batch `parentIndex` to its parent's DB id, producing the
 * (childId, parentId) links for a post-insert parent_id update.
 *
 * `symbolDbIds[i]` must correspond to `symbols[i]` — the same positional contract
 * the edge resolver relies on (insert order == RETURNING order for a single INSERT).
 * Only symbols that actually have a parent are returned.
 */
export function buildParentLinks(
  symbols: { parentIndex: number | null }[],
  symbolDbIds: string[],
): { id: string; parent_id: string }[] {
  const links: { id: string; parent_id: string }[] = [];
  for (let i = 0; i < symbols.length; i++) {
    const parentIndex = symbols[i].parentIndex;
    if (parentIndex === null) continue;
    const id = symbolDbIds[i];
    const parentId = symbolDbIds[parentIndex];
    if (id && parentId) links.push({ id, parent_id: parentId });
  }
  return links;
}

/** Convert extraction result to SymbolInsert array. Requires file_id and resolved parent DB ids. */
export function toSymbolInserts(
  result: ExtractionResult,
  fileId: string,
  qualifiedNames: string[],
  parentDbIds: (string | null)[],
): SymbolInsert[] {
  return result.symbols.map((sym, i) => ({
    file_id: fileId,
    name: sym.name,
    qualified_name: qualifiedNames[i],
    kind: sym.kind,
    parent_id: parentDbIds[i],
    start_line: sym.startLine,
    end_line: sym.endLine,
    signature: sym.signature,
    doc_comment: sym.docComment,
    visibility: sym.visibility,
    is_static: sym.isStatic,
    declared_type: sym.declaredType,
    min_params: sym.minParams,
    max_params: sym.maxParams,
    param_types: sym.paramTypes,
    param_names: sym.paramNames,
    extension_receiver: sym.extensionReceiver,
    is_local: sym.isLocal,
    type_params: sym.typeParams,
    param_type_vars: sym.paramTypeVars,
  }));
}
