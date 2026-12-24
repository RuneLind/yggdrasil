// Test entry: call each reader, and an incremental index run, before and right after a
// column is added to every ci_ table, on the pool DATABASE_URL and YGGDRASIL_DB_POOL_MAX
// give. Prints {<call>: "same" | "different" | <error>} as the last line of stdout.
// argv: <JSON repo config> <file to change>. Alters the schema: only for a database of its own.
import { appendFile } from "node:fs/promises";
import { closeDb } from "../../src/db/connection.ts";
import { DEFAULT_DATABASE_URL, openPostgres } from "../../src/db/postgres-connection.ts";
import { indexRepo } from "../../src/indexer/index.ts";
import { detectChangesTool, fileOutlineTool, symbolContextTool } from "../../src/mcp/server.ts";
import { analyzeTicket } from "../../src/search/analyze-ticket.ts";
import { analyzeImpact } from "../../src/search/impact.ts";

const config = JSON.parse(process.argv[2]);
const changed = process.argv[3];
const repo: string = config.name;
const { sql: other } = openPostgres(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL, { max: 1 });

let added = 0;
async function addColumns() {
  const tables = await other`SELECT relname FROM pg_class WHERE relkind = 'r' AND relname LIKE 'ci\_%' AND relnamespace = 'public'::regnamespace`;
  added++;
  for (const { relname } of tables) await other.unsafe(`ALTER TABLE ${relname} ADD COLUMN extra_${added} INT`);
}

const calls: Record<string, () => Promise<unknown>> = {
  impact: () => analyzeImpact("p.Svc.hentFrobnikert", { repo }),
  symbol_context: () => symbolContextTool({ qualified_name: "p.Svc.hentFrobnikert", repo }),
  "symbol_context, short name": () => symbolContextTool({ qualified_name: "hentFrobnikert", repo }),
  detect_changes: () => detectChangesTool({ repo }),
  analyze_ticket: () => analyzeTicket("hentFrobnikert", { repo }),
  file_outline: () => fileOutlineTool({ repo, path: "src/main/java/p/Svc.java" }),
  index: async () => {
    await appendFile(changed, "\n");
    const { durationMs: _, ...result } = await indexRepo(config, { skipEmbeddings: true });
    return result;
  },
  "index, full": async () => {
    const { durationMs: _, ...result } = await indexRepo(config, { skipEmbeddings: true, full: true });
    return result;
  },
};

const outcome: Record<string, string> = {};
for (const [name, call] of Object.entries(calls)) {
  try {
    await call();
    const before = JSON.stringify(await call());
    await addColumns();
    outcome[name] = JSON.stringify(await call()) === before ? "same" : "different";
  } catch (e) {
    outcome[name] = String(e);
  }
}
await other.end();
console.log(`\n${JSON.stringify(outcome)}`);
await closeDb();
