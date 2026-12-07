// Test entry: the server with no repo sync, plus an indexer driven over stdin, so a
// test can call tools while an index run is paused after Phase 1 or has failed.
// Env: DATABASE_URL (migrated), YGGDRASIL_PORT.
// stdin lines: `index <name> <path> run|pause|fail`, and `resume` while paused.
// stdout: `paused`, then `done` or `failed: <message>` per index line.
import { indexRepo } from "../../src/indexer/index.ts";
import { startServer } from "../../src/mcp/server.ts";

startServer({ repoSync: null });

let resume: (() => void) | null = null;
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk);
  let nl: number;
  while ((nl = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line === "resume") {
      resume?.();
      continue;
    }
    const [cmd, name, path, mode] = line.split(" ");
    if (cmd !== "index") continue;
    const afterExtract = async () => {
      if (mode === "fail") throw new Error("injected failure after Phase 1");
      if (mode === "pause") {
        console.log("paused");
        await new Promise<void>((r) => (resume = r));
      }
    };
    indexRepo({ name, path, languages: ["java"], exclude: [] }, { skipEmbeddings: true, afterExtract })
      .then(() => console.log("done"))
      .catch((e) => console.log(`failed: ${e instanceof Error ? e.message : e}`));
  }
}
