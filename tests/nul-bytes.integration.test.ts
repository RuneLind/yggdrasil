import { describe, test, expect, afterAll } from "bun:test";
import { createFixtureRepo, type FixtureRepo } from "./helpers/fixture-repo.ts";
import { sql } from "../src/db/connection.ts";

/**
 * A NUL byte in source (Postgres text columns refuse 0x00) must not fail an index
 * run: in a signature, a doc comment and a string-literal call argument.
 *
 * Run with: `YGGDRASIL_INTEGRATION_TESTS=1 bun test tests/nul-bytes.integration.test.ts`
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";

const SOURCE = `package p;

public class Nul {
    /** Doc with a \0 byte. */
    public void m(@X("a\0b") String s) {
        call("c\0d");
        "e\0f".trim();
    }

    void call(String v) {}
}
`;

describe.skipIf(!RUN)("NUL bytes in source", () => {
  let repo: FixtureRepo | undefined;

  afterAll(async () => {
    await repo?.cleanup();
  });

  test("the index run completes and stores the symbols, call sites and edges", async () => {
    repo = await createFixtureRepo({ "src/main/java/p/Nul.java": SOURCE }, ["java"]);

    const symbols = await sql<{ qualified_name: string; signature: string | null; doc_comment: string | null }[]>`
      SELECT s.qualified_name, s.signature, s.doc_comment FROM ci_symbols s
      JOIN ci_files f ON f.id = s.file_id JOIN ci_repos r ON r.id = f.repo_id
      WHERE r.name = ${repo.name} ORDER BY s.start_line
    `;
    expect(symbols.map((s) => s.qualified_name)).toEqual(["p.Nul", "p.Nul.m", "p.Nul.call"]);
    const m = symbols[1];
    expect(m.signature).toContain(`@X("a b")`);
    expect(m.signature).not.toContain("\0");
    expect(m.doc_comment).toContain("Doc with a");
    expect(m.doc_comment).not.toContain("\0");

    const sites = await sql<{ method_name: string; receiver: string | null }[]>`
      SELECT cs.method_name, cs.receiver FROM ci_call_sites cs
      JOIN ci_files f ON f.id = cs.file_id JOIN ci_repos r ON r.id = f.repo_id
      WHERE r.name = ${repo.name} ORDER BY cs.line
    `;
    expect(sites.map((c) => c.method_name)).toEqual(["call", "trim"]);
    expect(sites[1].receiver).toBe('"e f"');

    expect((await repo.edgesFrom("p.Nul.m", "calls")).map((e) => e.target)).toEqual(["p.Nul.call"]);
  });
});
