import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { createFixtureRepo, type FixtureRepo } from "./helpers/fixture-repo.ts";
import { sql } from "../src/db/connection.ts";

/**
 * ci_ts_bindings: each TypeScript import binding (file, local name) and each exported name
 * resolves to a symbol or, for a namespace, a module, through the melosys-web shapes:
 * a `hooks/index.ts` barrel, a `.js` import-then-export barrel, an `Api`-style namespace
 * re-export, `export *` chains, `export * as`, folder imports and HOC default exports.
 *
 * Run with: `YGGDRASIL_INTEGRATION_TESTS=1 bun test tests/ts-modules.integration.test.ts`
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";

const HOOKS_V1 = `export function useCallbackState() { return 1; }
export const useAsyncCallbackState = () => 2;
`;
// A new symbol first: every symbol of the file is re-inserted with a new id.
const HOOKS_V2 = `export function added() { return 0; }
export function useCallbackState() { return 1; }
export const useAsyncCallbackState = () => 2;
`;

const FILES: Record<string, string> = {
  "src/hooks/useCallbackState.ts": HOOKS_V1,
  "src/hooks/useIsMounted.ts": "export default function useIsMounted() { return true; }\n",
  "src/hooks/index.ts": [
    'export { useCallbackState, useAsyncCallbackState } from "./useCallbackState";',
    'export { default as useIsMounted } from "./useIsMounted";',
  ].join("\n"),
  "src/navFrontend/alert.tsx": "function Alert() { return null; }\n\nexport default Alert;\n",
  "src/navFrontend/button.tsx": "export function Button() { return null; }\n",
  "src/navFrontend/index.js": [
    'import Alert from "./alert";',
    'import { Button } from "./button";',
    'import { Box } from "@navikt/ds-react";',
    "export { Alert, Button, Box };",
  ].join("\n"),
  "src/services/modules/trygdeavgift.ts": "export const hentBeregnetTrygdeavgift = () => 1;\n",
  "src/services/modules/behandlinger/behandling.ts": "export const hentBehandling = () => 1;\n",
  "src/services/modules/behandlinger/index.js": 'import * as behandling from "./behandling";\nexport { behandling };\n',
  "src/services/api.ts": [
    'import * as Trygdeavgift from "./modules/trygdeavgift";',
    'import * as Behandlinger from "./modules/behandlinger";',
    "export { Trygdeavgift, Behandlinger };",
  ].join("\n"),
  "src/star/a.ts": "export function deep() { return 1; }\nexport default function hidden() { return 2; }\n",
  "src/star/b.ts": 'export * from "./a";\n',
  "src/star/c.ts": 'export * from "./b";\nexport * as Ns from "./a";\n',
  "src/comp/oppsummering.tsx": [
    "const connector = connect(mapState);",
    "function Oppsummering() { return null; }",
    "export default connector(Oppsummering);",
  ].join("\n"),
  "src/comp/other.tsx": "class Other {}\nexport default connect(a, b)(Other);\n",
  "src/app.tsx": [
    'import { useAsyncCallbackState as useAsync, useIsMounted } from "./hooks";',
    'import { useCallbackState } from "./hooks/useCallbackState";',
    'import Alert from "./navFrontend/alert";',
    'import * as Nav from "./navFrontend";',
    'import * as Api from "./services/api";',
    'import { deep, Ns, default as notReexported } from "./star/c";',
    'import Oppsummering from "./comp/oppsummering";',
    'import Other from "./comp/other";',
    'import React from "react";',
    'import missing from "./missing";',
    'import styles from "./app.less";',
    "export function App() { return null; }",
  ].join("\n"),
};

/** `role name → qualified name` or `→ module <path>` for every resolved binding of `path`. */
async function bindings(repo: string, path: string): Promise<string[]> {
  const rows = await sql<{ role: string; name: string; qn: string | null; module: string | null }[]>`
    SELECT b.role, b.name, s.qualified_name AS qn, tf.path AS module
    FROM ci_ts_bindings b
    JOIN ci_files f ON f.id = b.file_id
    JOIN ci_repos r ON r.id = f.repo_id
    LEFT JOIN ci_symbols s ON s.id = b.target_symbol_id
    LEFT JOIN ci_files tf ON tf.id = b.target_file_id
    WHERE r.name = ${repo} AND f.path = ${path}`;
  return rows.map((r) => `${r.role} ${r.name} → ${r.qn ?? `module ${r.module}`}`).sort();
}

/** The export `name` of the module a binding targets, one step of a member chain. */
async function memberOf(repo: string, path: string, chain: string[]): Promise<string> {
  const [first, ...rest] = chain;
  const [start] = await sql<{ symbol: string | null; file: string | null }[]>`
    SELECT b.target_symbol_id AS symbol, b.target_file_id AS file
    FROM ci_ts_bindings b JOIN ci_files f ON f.id = b.file_id JOIN ci_repos r ON r.id = f.repo_id
    WHERE r.name = ${repo} AND f.path = ${path} AND b.role = 'import' AND b.name = ${first}`;
  let cur = start;
  for (const step of rest) {
    if (!cur?.file) return "not a module";
    [cur] = await sql<{ symbol: string | null; file: string | null }[]>`
      SELECT target_symbol_id AS symbol, target_file_id AS file FROM ci_ts_bindings
      WHERE file_id = ${cur.file} AND role = 'export' AND name = ${step}`;
  }
  if (!cur) return "unresolved";
  if (cur.symbol) {
    const [s] = await sql<{ qn: string }[]>`SELECT qualified_name AS qn FROM ci_symbols WHERE id = ${cur.symbol}`;
    return s.qn;
  }
  const [f] = await sql<{ path: string }[]>`SELECT path FROM ci_files WHERE id = ${cur.file}`;
  return `module ${f.path}`;
}

describe.skipIf(!RUN)("TypeScript imports and exports (integration)", () => {
  let fx: FixtureRepo;

  beforeAll(async () => {
    fx = await createFixtureRepo(FILES, ["typescript", "tsx"]);
  });

  afterAll(async () => {
    await fx?.cleanup();
  });

  test("every import form resolves to its symbol or module", async () => {
    expect(await bindings(fx.name, "src/app.tsx")).toEqual([
      "export App → src/app.App",
      "import Alert → src/navFrontend/alert.Alert",
      "import Api → module src/services/api.ts",
      "import Nav → module src/navFrontend/index.js",
      "import Ns → module src/star/a.ts",
      "import Oppsummering → src/comp/oppsummering.Oppsummering",
      "import Other → src/comp/other.Other",
      "import deep → src/star/a.deep",
      "import useAsync → src/hooks/useCallbackState.useAsyncCallbackState",
      "import useCallbackState → src/hooks/useCallbackState.useCallbackState",
      "import useIsMounted → src/hooks/useIsMounted.useIsMounted",
    ]);
  });

  test("member chains step through namespace modules' exports", async () => {
    expect(await memberOf(fx.name, "src/app.tsx", ["Nav", "Alert"])).toBe("src/navFrontend/alert.Alert");
    expect(await memberOf(fx.name, "src/app.tsx", ["Nav", "Button"])).toBe("src/navFrontend/button.Button");
    expect(await memberOf(fx.name, "src/app.tsx", ["Nav", "Box"])).toBe("unresolved");
    expect(await memberOf(fx.name, "src/app.tsx", ["Api", "Trygdeavgift"])).toBe("module src/services/modules/trygdeavgift.ts");
    expect(await memberOf(fx.name, "src/app.tsx", ["Api", "Trygdeavgift", "hentBeregnetTrygdeavgift"]))
      .toBe("src/services/modules/trygdeavgift.hentBeregnetTrygdeavgift");
    expect(await memberOf(fx.name, "src/app.tsx", ["Api", "Behandlinger", "behandling", "hentBehandling"]))
      .toBe("src/services/modules/behandlinger/behandling.hentBehandling");
    expect(await memberOf(fx.name, "src/app.tsx", ["Ns", "deep"])).toBe("src/star/a.deep");
  });

  test("a module's exports list names reached through export *, without default", async () => {
    expect(await bindings(fx.name, "src/star/c.ts")).toEqual([
      "export Ns → module src/star/a.ts",
      "export deep → src/star/a.deep",
    ]);
  });

  test("re-extracting a target file keeps the bindings on its new symbol ids; removing one drops them", async () => {
    const before = await sql<{ id: string }[]>`
      SELECT s.id FROM ci_symbols s JOIN ci_files f ON f.id = s.file_id JOIN ci_repos r ON r.id = f.repo_id
      WHERE r.name = ${fx.name} AND s.qualified_name = 'src/hooks/useCallbackState.useAsyncCallbackState'`;
    await fx.reindex({ "src/hooks/useCallbackState.ts": HOOKS_V2 }, ["src/comp/other.tsx"]);
    const after = await sql<{ id: string }[]>`
      SELECT s.id FROM ci_symbols s JOIN ci_files f ON f.id = s.file_id JOIN ci_repos r ON r.id = f.repo_id
      WHERE r.name = ${fx.name} AND s.qualified_name = 'src/hooks/useCallbackState.useAsyncCallbackState'`;
    expect(after[0].id).not.toBe(before[0].id);

    const app = await bindings(fx.name, "src/app.tsx");
    expect(app).toContain("import useAsync → src/hooks/useCallbackState.useAsyncCallbackState");
    expect(app).toContain("import useCallbackState → src/hooks/useCallbackState.useCallbackState");
    expect(app.some((b) => b.startsWith("import Other "))).toBe(false);
    expect(await bindings(fx.name, "src/hooks/index.ts")).toEqual([
      "export useAsyncCallbackState → src/hooks/useCallbackState.useAsyncCallbackState",
      "export useCallbackState → src/hooks/useCallbackState.useCallbackState",
      "export useIsMounted → src/hooks/useIsMounted.useIsMounted",
    ]);
    // The ids stored are the current ones, not dangling.
    const [{ n }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ci_ts_bindings b JOIN ci_files f ON f.id = b.file_id
      JOIN ci_repos r ON r.id = f.repo_id
      WHERE r.name = ${fx.name} AND b.name = 'useAsync' AND b.target_symbol_id = ${after[0].id}`;
    expect(n).toBe(1);
  });

  test("deleting the repo leaves no rows in the TypeScript tables", async () => {
    const extra = await createFixtureRepo({ "a.ts": 'import { b } from "./b";\nexport { b };\n', "b.ts": "export function b() {}\n" }, ["typescript"]);
    const ids = (await sql<{ id: string }[]>`
      SELECT f.id FROM ci_files f JOIN ci_repos r ON r.id = f.repo_id WHERE r.name = ${extra.name}`).map((r) => r.id);
    await extra.cleanup();
    const [{ n }] = await sql<{ n: number }[]>`
      SELECT (SELECT count(*) FROM ci_ts_imports WHERE file_id = ANY(${ids}::uuid[]))
           + (SELECT count(*) FROM ci_ts_exports WHERE file_id = ANY(${ids}::uuid[]))
           + (SELECT count(*) FROM ci_ts_bindings WHERE file_id = ANY(${ids}::uuid[])) AS n`;
    expect(Number(n)).toBe(0);
  });
});
