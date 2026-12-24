import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { inTransaction, sql } from "../src/db/connection.ts";
import { getIncomingEdges, getOutgoingEdges } from "../src/db/edges.ts";

/**
 * getIncomingEdges and getOutgoingEdges list a symbol's neighbours in one order, whatever
 * the query plan and the database's collation. Gated on YGGDRASIL_INTEGRATION_TESTS=1.
 */
const RUN = process.env.YGGDRASIL_INTEGRATION_TESTS === "1";

/**
 * The neighbours in the wanted order. Each row differs from the one above it in the key
 * named beside it, and no later key but `kind` puts the two in that order: they tie there
 * or go the other way round. Upper case comes before lower case only under COLLATE "C".
 */
const WANTED = [
  { qn: "p.B.m", path: "z.java", line: 90, kind: "calls", start: 90 },
  { qn: "p.a.m", path: "s/B.java", line: 80, kind: "calls", start: 80 }, // qualified name
  { qn: "p.a.m", path: "s/a.java", line: 5, kind: "overrides", start: 79 }, // file
  { qn: "p.a.m", path: "s/a.java", line: 10, kind: "calls", start: 78 }, // line of the edge
  { qn: "p.a.m", path: "s/a.java", line: null, kind: "calls", start: 77 }, // no line: last
  { qn: "p.a.m", path: "s/a.java", line: null, kind: "extends", start: 76 }, // kind
  { qn: "p.a.m", path: "s/a.java", line: null, kind: "implements", start: 60 }, // kind
  { qn: "p.a.m", path: "s/a.java", line: null, kind: "implements", start: 61 }, // the neighbour's line
  { qn: "p.a.m", path: "s/a.java", line: null, kind: "implements", start: 61 }, // edge id
];
const LAST = WANTED.length - 1;
/** Falls along WANTED, except between the last two. */
const rank = (i: number) => (i >= LAST - 1 ? i - LAST + 2 : 100 - i);

const PLANS = {
  "nested loops": ["enable_hashjoin", "enable_mergejoin"],
  "hash joins": ["enable_nestloop", "enable_mergejoin"],
  "merge joins": ["enable_nestloop", "enable_hashjoin"],
};

describe.skipIf(!RUN)("the order of a symbol's edges", () => {
  const repo = `itest-order-${crypto.randomUUID().slice(0, 8)}`;
  const neighbours: string[] = [];
  let hub: string;

  beforeAll(async () => {
    const [{ id: repoId }] = await sql`INSERT INTO ci_repos (name, path) VALUES (${repo}, '/none') RETURNING id`;
    const files = new Map<string, string>();
    for (const path of new Set(WANTED.map((w) => w.path))) {
      const [{ id }] = await sql`
        INSERT INTO ci_files (repo_id, path, language, content_hash) VALUES (${repoId}, ${path}, 'java', '') RETURNING id`;
      files.set(path, id);
    }
    const symbol = async (qn: string, path: string, start: number) => {
      const [{ id }] = await sql`
        INSERT INTO ci_symbols (file_id, name, qualified_name, kind, start_line, end_line)
        VALUES (${files.get(path)!}, 'm', ${qn}, 'method', ${start}, ${start}) RETURNING id`;
      return id as string;
    };
    hub = await symbol("p.Hub.m", "z.java", 1);
    const prefix = crypto.randomUUID().slice(0, 24);
    const edgeId = (n: number) => `${prefix}${String(n).padStart(12, "0")}`;
    // Rows go in last first, so reading them as stored gives the wanted order backwards.
    for (let i = LAST; i >= 0; i--) {
      const w = WANTED[i];
      neighbours[i] = await symbol(w.qn, w.path, w.start);
      await sql`
        INSERT INTO ci_edges (id, source_id, target_id, kind, line) VALUES
          (${edgeId(rank(i))}, ${neighbours[i]}, ${hub}, ${w.kind}, ${w.line}),
          (${edgeId(1000 + rank(i))}, ${hub}, ${neighbours[i]}, ${w.kind}, ${w.line})`;
    }
  });
  afterAll(async () => {
    await sql`DELETE FROM ci_repos WHERE name = ${repo}`;
  });

  for (const [name, get] of [["getIncomingEdges", getIncomingEdges], ["getOutgoingEdges", getOutgoingEdges]] as const) {
    test.each(Object.entries(PLANS))(`${name}, %s: name, file, line, kind, the neighbour's line, id`, async (_, off) => {
      const rows = await inTransaction(async () => {
        for (const setting of off) await sql`SELECT set_config(${setting}, 'off', true)`;
        return get(hub);
      });
      const position = new Map(neighbours.map((id, i) => [id, i]));
      expect(rows.map((r) => position.get(r.symbol_id))).toEqual(WANTED.map((_, i) => i));
    });
  }
});
