// Test entry: run one reader, or an index run, on the pool DATABASE_URL and
// YGGDRASIL_DB_POOL_MAX give, and print its answer as the last line of stdout.
// argv: <reader> <JSON arguments>.
import { closeDb } from "../../src/db/connection.ts";
import { indexRepo } from "../../src/indexer/index.ts";
import { detectChangesTool, fileOutlineTool, symbolContextTool } from "../../src/mcp/server.ts";
import { analyzeTicket } from "../../src/search/analyze-ticket.ts";
import { analyzeImpact } from "../../src/search/impact.ts";

const readers: Record<string, (args: any) => Promise<unknown>> = {
  impact: ({ qualified_name, repo }) => analyzeImpact(qualified_name, { repo }),
  symbol_context: symbolContextTool,
  detect_changes: detectChangesTool,
  analyze_ticket: ({ ticket, repo }) => analyzeTicket(ticket, { repo }),
  file_outline: fileOutlineTool,
  index: ({ config, options }) => indexRepo(config, options),
};

const [name, args] = process.argv.slice(2);
const answer = await readers[name](JSON.parse(args));
console.log(`\n${JSON.stringify(answer)}`);
await closeDb();
