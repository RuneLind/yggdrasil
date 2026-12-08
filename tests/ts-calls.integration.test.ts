import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { createFixtureRepo, type FixtureRepo } from "./helpers/fixture-repo.ts";

/**
 * TypeScript `calls` edges through ci_ts_bindings, one test per call shape melosys-web
 * uses: named and default imports called or rendered, `<Nav.X>` on a namespace import,
 * two- and three-level namespace chains through a barrel that re-exports namespaces, a
 * `connector(X)` default import rendered, `this.m()`, a static property step
 * `Table.DataCell = DataCell`, and the sites that stay unresolved or have no owner.
 *
 * Run with: `YGGDRASIL_INTEGRATION_TESTS=1 bun test tests/ts-calls.integration.test.ts`
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";

const FILES: Record<string, string> = {
  "src/hooks/useCallbackState.ts": "export const useAsyncCallbackState = () => 2;\nexport function useCallbackState() { return 1; }\n",
  "src/hooks/index.ts": 'export { useAsyncCallbackState, useCallbackState } from "./useCallbackState";\n',
  "src/navFrontend/alert.tsx": "function Alert() { return null; }\n\nexport default Alert;\n",
  "src/navFrontend/table.tsx": [
    "function Table() { return null; }",
    "function DataCell() { return null; }",
    "Table.DataCell = DataCell;",
    "export default Table;",
  ].join("\n"),
  "src/navFrontend/index.js": [
    'import Alert from "./alert";',
    'import Table from "./table";',
    'import { Box } from "@navikt/ds-react";',
    "export { Alert, Table, Box };",
  ].join("\n"),
  "src/services/modules/trygdeavgift.ts": "export const hentBeregnetTrygdeavgift = () => 1;\n",
  "src/services/modules/behandlinger/behandling.ts": "export const hentBehandling = () => 1;\n",
  "src/services/modules/behandlinger/index.js": 'import * as behandling from "./behandling";\nexport { behandling };\n',
  "src/services/api.ts": [
    'import * as Trygdeavgift from "./modules/trygdeavgift";',
    'import * as Behandlinger from "./modules/behandlinger";',
    "export { Trygdeavgift, Behandlinger };",
  ].join("\n"),
  "src/comp/oppsummering.tsx": [
    'import { connect } from "react-redux";',
    "const connector = connect(mapState);",
    "function Oppsummering() { return null; }",
    "export default connector(Oppsummering);",
  ].join("\n"),
  "src/comp/teller.tsx": [
    "export class Teller {",
    "  tell() { return this.pluss(1) + this.minus(1) + this.arvet(); }",
    "  pluss(n: number) { return n; }",
    "  minus = (n: number) => -n;",
    "}",
  ].join("\n"),
  "src/app.tsx": [
    'import { useAsyncCallbackState, useCallbackState as useCb } from "./hooks";',
    'import Alert from "./navFrontend/alert";',
    'import * as Nav from "./navFrontend";',
    'import * as Api from "./services/api";',
    'import Oppsummering from "./comp/oppsummering";',
    'import { useState } from "react";',
    "",
    "const Modulnivaa = <Nav.Alert />;",
    "useCallbackState();",
    "",
    "function lokal() { return 1; }",
    "",
    "export const App = () => {",
    "  const [x, setX] = useState(0);",
    "  useAsyncCallbackState();",
    "  useCb();",
    "  const hent = () => Api.Trygdeavgift.hentBeregnetTrygdeavgift();",
    "  Api.Behandlinger.behandling.hentBehandling();",
    "  setX(1);",
    "  lokal();",
    "  return (",
    "    <div>",
    "      <Alert />",
    "      <Nav.Alert>tekst</Nav.Alert>",
    "      <Nav.Table.DataCell />",
    "      <Nav.Table.Mangler />",
    "      <Nav.Box />",
    "      <Oppsummering />",
    "    </div>",
    "  );",
    "};",
    "",
    "export function Skygge(lokal: () => number) {",
    "  return lokal();",
    "}",
  ].join("\n"),
  "src/fix/b.ts": "export const foo = () => 1;\n",
  "src/fix/switch.tsx": [
    'import { foo } from "./b";',
    "export function F(k: number) {",
    "  switch (k) {",
    "    case 1: const foo = () => 1; foo();",
    "  }",
    "}",
  ].join("\n"),
  "src/fix/a.tsx": [
    "export class A {",
    "  render() { const h = { save() { return 1; } }; return h; }",
    "  go() { this.save(); }",
    "  run() {",
    "    const o = { m() { this.save(); } };",
    "    const f = () => this.save();",
    "    function g() { this.save(); }",
    "    return [o, f, g];",
    "  }",
    "  save() { return 2; }",
    "}",
    "export class B {",
    "  handlers = { onClick() { this.save(); } };",
    "  save() { return 3; }",
    "}",
  ].join("\n"),
  "src/fix/this2.tsx": [
    "export class B {",
    "  handlers = { onClick() { return 1; } };",
    "  go() { this.onClick(); }",
    "}",
    "export class A {",
    "  save() { return 1; }",
    "  run() { const X = class { m() { this.save(); } }; return X; }",
    "  run2() { abstract class C { m() { this.save(); } } return C; }",
    "  run3() { class L { x = this.save(); static { this.save(); } } return L; }",
    "  run4() { function* g() { this.save(); } const k = function* () { this.save(); }; return [g, k]; }",
    "  ok() { this.save(); }",
    "}",
    "export class S {",
    "  inst() { return 1; }",
    "  static st() { return this.inst(); }",
    "  static sm() { return 2; }",
    "  go() { return this.sm(); }",
    "  static ss() { return this.sm(); }",
    "  static sf = () => this.sm();",
    "  create() { return 1; }",
    "  static create() { return 2; }",
    "  make() { return this.create(); }",
    "  static smake() { return this.create(); }",
    "}",
    "export function outer() {",
    "  class L { save() { return 1; } h = () => this.save(); }",
    "  return L;",
    "}",
  ].join("\n"),
  "src/fix/tags.tsx": [
    'import * as Nav from "./nav";',
    'import { Alert } from "./nav";',
    "export function T() {",
    "  return <div><Alert /><Nav.Alert /></div>;",
    "}",
  ].join("\n"),
  "src/fix/nav.tsx": "export function Alert() { return null; }\n",
};

describe.skipIf(!RUN)("TypeScript calls (integration)", () => {
  let repo: FixtureRepo;

  beforeAll(async () => {
    repo = await createFixtureRepo(FILES, ["typescript", "tsx"]);
  }, 60_000);

  afterAll(async () => {
    await repo?.cleanup();
  });

  const callsFrom = async (source: string) =>
    (await repo.edgesFrom(source, "calls")).map((e) => `${e.target} ${e.resolution} @${e.line}`).sort();

  test("App: every resolvable shape, each with its resolution", async () => {
    expect(await callsFrom("src/app.App")).toEqual([
      "src/comp/oppsummering.Oppsummering static @28",
      "src/hooks/useCallbackState.useAsyncCallbackState static @15",
      "src/hooks/useCallbackState.useCallbackState static @16",
      "src/navFrontend/alert.Alert chain @24",
      "src/navFrontend/alert.Alert static @23",
      "src/navFrontend/table.DataCell chain @25",
      "src/services/modules/behandlinger/behandling.hentBehandling chain @18",
      "src/services/modules/trygdeavgift.hentBeregnetTrygdeavgift chain @17",
      "src/app.lokal local @20",
    ].sort());
  });

  test("a call in a nested arrow belongs to the enclosing const function", async () => {
    const edges = await repo.edgesTo("src/services/modules/trygdeavgift.hentBeregnetTrygdeavgift", "calls");
    expect(edges.map((e) => e.source)).toEqual(["src/app.App"]);
  });

  test("a member past a symbol without a static property stays unresolved, never the prefix", async () => {
    const toTable = await repo.edgesTo("src/navFrontend/table.Table", "calls");
    expect(toTable).toEqual([]);
  });

  test("module-level calls and JSX have no owner and give no edge", async () => {
    const alertCallers = await repo.edgesTo("src/navFrontend/alert.Alert", "calls");
    expect(alertCallers.map((e) => e.line).sort()).toEqual([23, 24]);
    const cbCallers = await repo.edgesTo("src/hooks/useCallbackState.useCallbackState", "calls");
    expect(cbCallers.map((e) => e.line)).toEqual([16]);
  });

  test("a parameter that shadows a module function is not that function", async () => {
    expect(await callsFrom("src/app.Skygge")).toEqual([]);
  });

  test("this.m() reaches the class's method and arrow field; an inherited name stays unresolved", async () => {
    expect(await callsFrom("src/comp/teller.Teller.tell")).toEqual([
      "src/comp/teller.Teller.minus local @2",
      "src/comp/teller.Teller.pluss local @2",
    ]);
  });

  test("a const in a switch case shadows the import of its name", async () => {
    expect(await callsFrom("src/fix/switch.F")).toEqual([]);
  });

  test("this.save() reaches the class's own save, not an object literal's, and not from a function that rebinds this", async () => {
    // Both saves are named src/fix/a.A.save: the class's is the one on line 10.
    const edges = await repo.edgesTo("src/fix/a.A.save", "calls");
    expect(edges.map((e) => `${e.source} ${e.resolution} @${e.line} -> ${e.targetLine}`).sort()).toEqual([
      "src/fix/a.A.go local @3 -> 10",
      "src/fix/a.A.run local @6 -> 10",
    ]);
    expect(await repo.edgesTo("src/fix/a.B.save", "calls")).toEqual([]);
  });

  test("an object literal's method in a class field is not a this.m() target", async () => {
    expect(await callsFrom("src/fix/this2.B.go")).toEqual([]);
  });

  test("this.save() from a class expression, abstract class, local class initializer or generator is not the owner's save", async () => {
    const edges = await repo.edgesTo("src/fix/this2.A.save", "calls");
    expect(edges.map((e) => `${e.source} ${e.resolution} @${e.line}`)).toEqual(["src/fix/this2.A.ok local @11"]);
  });

  test("this.m() in a static member reaches static members only, in an instance member instance members only", async () => {
    const edges = async (target: string) =>
      (await repo.edgesTo(target, "calls")).map((e) => `${e.source} @${e.line} -> ${e.targetLine}`).sort();
    expect(await edges("src/fix/this2.S.inst")).toEqual([]);
    expect(await edges("src/fix/this2.S.sm")).toEqual(["src/fix/this2.S.sf @19 -> 16", "src/fix/this2.S.ss @18 -> 16"]);
    expect(await edges("src/fix/this2.S.create")).toEqual(["src/fix/this2.S.make @22 -> 20", "src/fix/this2.S.smake @23 -> 21"]);
  });

  test("an arrow field of a class declared in a function reaches its own class's method", async () => {
    expect(await callsFrom("src/fix/this2.L.h")).toEqual(["src/fix/this2.L.save local @26"]);
  });

  test("an import and a namespace step to one target on one line keep the strongest tag", async () => {
    expect(await callsFrom("src/fix/tags.T")).toEqual(["src/fix/nav.Alert static @4"]);
  });

  test("an incremental reindex of a callee file rebuilds the callers' edges into it", async () => {
    await repo.reindex({ "src/services/modules/trygdeavgift.ts": "export function tom() {}\nexport const hentBeregnetTrygdeavgift = () => 1;\n" });
    const edges = await repo.edgesTo("src/services/modules/trygdeavgift.hentBeregnetTrygdeavgift", "calls");
    expect(edges.map((e) => `${e.source} ${e.resolution}`)).toEqual(["src/app.App chain"]);
  });
});
