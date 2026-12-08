import type { Node as SyntaxNode } from "web-tree-sitter";
import { nodeText } from "./ast-utils.ts";
import { classifyReceiver, type ExtractedCall } from "./scope-walk.ts";

/**
 * TypeScript call sites and JSX uses, each with its callee as a member chain: `f()` and
 * `<Foo />` (receiver null), `this.m()` (receiver `this`), `Api.X.f()` and `<Nav.Alert>`
 * (receiver `Api.X` / `Nav`). A callee that is not an identifier path (`f()()`, `a[0]()`,
 * `this.a.b()` keeps its `this.a` receiver and stays unresolved) is still a call site; an
 * intrinsic JSX element (`<div>`) is not. `receiverDeclared`: the chain's first identifier
 * is a parameter or local declaration of an enclosing function or block, so it is not the
 * module binding of that name (Phase 2 leaves such a site unresolved); for a `this` head,
 * `this` is not the class of the member that owns the site (see thisBinding).
 */
export function extractTsCalls(root: SyntaxNode, source: string, calls: ExtractedCall[]): void {
  const scopes: Set<string>[] = [];
  const declared = (name: string) => scopes.some((s) => s.has(name));
  // Per enclosing `this`-binding construct, innermost last: whether its `this` is the class.
  const thisIsClass: boolean[] = [];
  // Module-level `this` rebinds nothing; such a site has no class to resolve against anyway.
  const thisDeclared = () => thisIsClass.length > 0 && !thisIsClass[thisIsClass.length - 1];

  const record = (callee: SyntaxNode, site: SyntaxNode, argCount: number | null) => {
    const path = calleePath(callee, source);
    if (path === null) {
      calls.push(site_(site, null, "chain-or-expression", nodeText(callee, source).slice(0, 200), false, argCount));
      return;
    }
    const head = path[0];
    if (path.length === 1) {
      calls.push(site_(site, null, "none", head, declared(head), argCount));
      return;
    }
    const receiver = path.slice(0, -1).join(".");
    const kind = receiver === "this" ? "this" : classifyReceiver(receiver);
    calls.push(site_(site, receiver, kind, path[path.length - 1], head === "this" ? thisDeclared() : declared(head), argCount));
  };

  const visit = (node: SyntaxNode) => {
    const frame = scopeFrame(node, source);
    if (frame) scopes.push(frame);
    const binding = thisBinding(node);
    if (binding !== null) thisIsClass.push(binding);

    if (node.type === "call_expression") {
      const fn = node.childForFieldName("function");
      const args = node.childForFieldName("arguments");
      // `import("./x")` and tagged templates (`styled.div\`…\``) are not calls of a binding.
      if (fn && fn.type !== "import" && args?.type === "arguments") {
        const spread = args.namedChildren.some((a) => a?.type === "spread_element");
        record(fn, node, spread ? null : args.namedChildCount);
      }
    } else if (node.type === "jsx_opening_element" || node.type === "jsx_self_closing_element") {
      const name = node.childForFieldName("name");
      // `<div>`: an intrinsic element; `<>`: a fragment.
      if (name && !(name.type === "identifier" && /^[a-z]/.test(nodeText(name, source)))) record(name, node, null);
    }

    for (let i = 0; i < node.namedChildCount; i++) visit(node.namedChild(i)!);
    if (frame) scopes.pop();
    if (binding !== null) thisIsClass.pop();
  };
  visit(root);
}

function site_(
  node: SyntaxNode, receiver: string | null, receiverKind: ExtractedCall["receiverKind"], methodName: string,
  receiverDeclared: boolean, argCount: number | null,
): ExtractedCall {
  return {
    receiver, receiverKind, receiverType: null, receiverDeclared, receiverStep: null, navigation: false,
    methodName, argCount, argTypes: [], argNames: null, implicitReceiverType: null,
    line: node.startPosition.row + 1, startIndex: node.startIndex,
  };
}

/** `a`, `a.b.c`, `this.m`, `a?.b` → its identifiers; null for any other callee. */
function calleePath(node: SyntaxNode, source: string): string[] | null {
  if (node.type === "identifier" || node.type === "this" || node.type === "property_identifier") {
    return [nodeText(node, source)];
  }
  if (node.type === "member_expression" || node.type === "nested_identifier") {
    const object = node.childForFieldName("object") ?? node.namedChild(0);
    const property = node.childForFieldName("property") ?? node.namedChild(node.namedChildCount - 1);
    if (!object || !property || property.type === "private_property_identifier") return null;
    const head = calleePath(object, source);
    return head === null ? null : [...head, nodeText(property, source)];
  }
  if (node.type === "non_null_expression" || node.type === "parenthesized_expression") {
    const inner = node.namedChild(0);
    return inner && node.namedChildCount === 1 ? calleePath(inner, source) : null;
  }
  return null;
}

/**
 * Whether `node` rebinds `this`, and whether to the class whose stored member owns the
 * calls inside it: a method or arrow field of a class declaration's body (a symbol, parent
 * that class; the site's owner when `this` binds there). Any other non-arrow function, an
 * object literal's method, a member of a class expression or abstract class (not stored),
 * a plain field initializer or a static block (no member of the class owns their calls)
 * binds it to something else. Null for a node that does not rebind it (arrows inherit it).
 */
function thisBinding(node: SyntaxNode): boolean | null {
  switch (node.type) {
    case "method_definition":
      return inClassDeclaration(node);
    case "public_field_definition":
      return inClassDeclaration(node) && node.childForFieldName("value")?.type === "arrow_function";
    case "class_static_block":
    case "function_declaration":
    case "function_expression":
    case "generator_function":
    case "generator_function_declaration":
      return false;
  }
  return null;
}

function inClassDeclaration(member: SyntaxNode): boolean {
  return member.parent?.type === "class_body" && member.parent.parent?.type === "class_declaration";
}

const FUNCTION_NODES: ReadonlySet<string> = new Set([
  "function_declaration", "function_expression", "arrow_function", "method_definition",
  "generator_function", "generator_function_declaration",
]);

/**
 * The names a node declares for the code inside it: a function's parameters (and a
 * function expression's own name), a block's `const`/`let`/`var`, function and class
 * declarations, a `for` header's declaration, a `catch` parameter. Null when it opens
 * no scope. The program is not a scope here: its names are the module bindings.
 */
function scopeFrame(node: SyntaxNode, source: string): Set<string> | null {
  const names = new Set<string>();
  if (FUNCTION_NODES.has(node.type)) {
    const params = node.childForFieldName("parameters");
    if (params) patternNames(params, source, names);
    const single = node.childForFieldName("parameter");
    if (single) patternNames(single, source, names);
    if (node.type === "function_expression" || node.type === "generator_function") {
      const name = node.childForFieldName("name");
      if (name) names.add(nodeText(name, source));
    }
    return names;
  }
  if (node.type === "statement_block") {
    for (let i = 0; i < node.namedChildCount; i++) declarationNames(node.namedChild(i)!, source, names);
    return names;
  }
  // One block scope for the whole switch: its declarations sit in the case/default clauses.
  if (node.type === "switch_body") {
    for (let i = 0; i < node.namedChildCount; i++) {
      const clause = node.namedChild(i)!;
      for (let j = 0; j < clause.namedChildCount; j++) declarationNames(clause.namedChild(j)!, source, names);
    }
    return names;
  }
  if (node.type === "for_statement" || node.type === "for_in_statement") {
    const init = node.childForFieldName("initializer") ?? node.childForFieldName("left");
    if (init) {
      if (init.type === "lexical_declaration" || init.type === "variable_declaration") declarationNames(init, source, names);
      else if (node.type === "for_in_statement" && hasDeclarationKeyword(node)) patternNames(init, source, names);
    }
    return names;
  }
  if (node.type === "catch_clause") {
    const param = node.childForFieldName("parameter");
    if (param) patternNames(param, source, names);
    return names;
  }
  return null;
}

/** `for (const x of …)`: the grammar puts the pattern in `left` and the keyword beside it. */
function hasDeclarationKeyword(node: SyntaxNode): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const t = node.child(i)!.type;
    if (t === "const" || t === "let" || t === "var") return true;
  }
  return false;
}

function declarationNames(stmt: SyntaxNode, source: string, out: Set<string>): void {
  const decl = stmt.type === "export_statement" ? stmt.childForFieldName("declaration") : stmt;
  if (!decl) return;
  if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
    for (let i = 0; i < decl.namedChildCount; i++) {
      const d = decl.namedChild(i)!;
      if (d.type !== "variable_declarator") continue;
      const name = d.childForFieldName("name");
      if (name) patternNames(name, source, out);
    }
  } else if (
    decl.type === "function_declaration" || decl.type === "generator_function_declaration" ||
    decl.type === "class_declaration" || decl.type === "abstract_class_declaration" || decl.type === "enum_declaration"
  ) {
    const name = decl.childForFieldName("name");
    if (name) out.add(nodeText(name, source));
  }
}

/** Every identifier a binding pattern declares: not property keys, not default values. */
function patternNames(node: SyntaxNode, source: string, out: Set<string>): void {
  switch (node.type) {
    case "identifier":
    case "shorthand_property_identifier_pattern":
      out.add(nodeText(node, source));
      return;
    case "assignment_pattern":
    case "object_assignment_pattern": {
      const left = node.childForFieldName("left") ?? node.namedChild(0);
      if (left) patternNames(left, source, out);
      return;
    }
    case "pair_pattern": {
      const value = node.childForFieldName("value");
      if (value) patternNames(value, source, out);
      return;
    }
    case "required_parameter":
    case "optional_parameter": {
      const pattern = node.childForFieldName("pattern");
      if (pattern) patternNames(pattern, source, out);
      return;
    }
    case "formal_parameters":
    case "object_pattern":
    case "array_pattern":
    case "rest_pattern":
      for (let i = 0; i < node.namedChildCount; i++) patternNames(node.namedChild(i)!, source, out);
      return;
  }
}

export interface TsStaticProperty {
  /** `Table` in `Table.DataCell = DataCell`. */
  object: string;
  property: string;
  /** The identifier assigned. */
  value: string;
  line: number;
}

/** Module-level `X.p = Y` statements with identifiers on both sides. */
export function extractTsStaticProperties(root: SyntaxNode, source: string): TsStaticProperty[] {
  const out: TsStaticProperty[] = [];
  for (let i = 0; i < root.namedChildCount; i++) {
    const stmt = root.namedChild(i)!;
    if (stmt.type !== "expression_statement") continue;
    const expr = stmt.namedChild(0);
    if (expr?.type !== "assignment_expression") continue;
    const left = expr.childForFieldName("left");
    const right = expr.childForFieldName("right");
    if (left?.type !== "member_expression" || right?.type !== "identifier") continue;
    const object = left.childForFieldName("object");
    const property = left.childForFieldName("property");
    if (object?.type !== "identifier" || property?.type !== "property_identifier") continue;
    out.push({
      object: nodeText(object, source), property: nodeText(property, source), value: nodeText(right, source),
      line: stmt.startPosition.row + 1,
    });
  }
  return out;
}
