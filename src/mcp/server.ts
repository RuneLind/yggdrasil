import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { join, relative, resolve, sep } from "node:path";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { z } from "zod";
import { hybridSearch } from "../search/hybrid-search.ts";
import { analyzeImpact } from "../search/impact.ts";
import { ARCHETYPES, type Archetype } from "../search/archetype.ts";
import { detectChanges, DetectChangesError } from "../search/detect-changes.ts";
import { analyzeTicket } from "../search/analyze-ticket.ts";
import { attachLinks } from "../search/links.ts";
import { lookupSymbols, NoSymbolAtLineError, overloadOf, type Target } from "../search/lookup.ts";
import { callerCount, edgeBuckets } from "../search/symbol-context.ts";
import { getSymbolsByFile } from "../db/symbols.ts";
import { getIncomingEdges, getOutgoingEdges, type EdgeNeighbor } from "../db/edges.ts";
import { getRepo, listRepos, listReposWithStats } from "../db/repos.ts";
import { dbTlsNotes, inSnapshot, sql } from "../db/connection.ts";
import { tlsLogLine } from "../db/postgres-connection.ts";
import {
  SearchTracer,
  ImpactTracer,
  PatternTracer,
  DetectChangesTracer,
  shouldTrace,
} from "../tracing/trace.ts";
import { defaultTraceStore, pointerModeEnabled, tracePointerLine } from "../tracing/trace-store.ts";
import { githubBaseFor, githubBlobUrl, headCommit } from "../github-links.ts";
import type { RepoSync } from "../sync/repo-sync.ts";
import { repoSyncFromEnv } from "../sync/from-env.ts";

const PORT = parseInt(process.env.YGGDRASIL_PORT ?? "9130", 10);
// Loopback by default; the pod sets 0.0.0.0 so the kubelet probes and muninn reach it.
const HOST = process.env.YGGDRASIL_HOST || "127.0.0.1";

/** Construct a tracer iff tracing is requested and pointer mode is enabled (the only supported wire format). */
function gateTracer<T>(traceArg: boolean | undefined, ctor: () => T): T | undefined {
  return shouldTrace(traceArg) && pointerModeEnabled() ? ctor() : undefined;
}

/** Stash a trace and return the pointer line to append to a tool's text output. */
function maybeAppendTracePointer(tracer: { toJSON(): unknown } | undefined): string {
  if (!tracer) return "";
  const traceId = defaultTraceStore().put(tracer.toJSON());
  return tracePointerLine(traceId, PORT);
}

/** JSON-stringify the payload, append the optional trace pointer line, wrap as a text response. */
function jsonResponseWithTrace(data: unknown, tracer: { toJSON(): unknown } | undefined) {
  return textResponse(JSON.stringify(data, null, 2) + maybeAppendTracePointer(tracer));
}

/**
 * Resolve a caller-supplied repo-relative path against the repo root, refusing any
 * path that *lexically* escapes the root (`../../etc/passwd`, absolute paths, `..`
 * climbs, sibling-dir prefix collisions). Returns null on escape so the tool can reject
 * without touching the file. Containment is checked on the normalized absolute path.
 *
 * Lexical only — symlinks are not resolved here; `realSourcePath` adds that check.
 */
export function resolveSourcePath(repoPath: string, filePath: string): string | null {
  // A NUL byte passes the lexical containment check but makes Bun.file()/fs throw
  // (TypeError: must be a string without null bytes) instead of returning cleanly.
  if (filePath.includes("\0")) return null;
  const root = resolve(repoPath);
  const full = resolve(root, filePath);
  // Must be strictly inside root (root + separator). Equality (full === root) means the
  // path resolved to the repo dir itself — not a file — so reject that too.
  if (!full.startsWith(root + sep)) return null;
  return full;
}

/**
 * `resolveSourcePath` plus a realpath check: the file's real path must lie inside
 * the repo root's real path, so a symlink in a repo cannot reach `/etc/passwd`,
 * `/proc/self/environ` or a mounted certificate.
 */
export async function realSourcePath(
  repoPath: string,
  filePath: string,
): Promise<{ path: string } | { error: "escape" | "missing" }> {
  const lexical = resolveSourcePath(repoPath, filePath);
  if (!lexical) return { error: "escape" };
  let root: string;
  let real: string;
  try {
    root = await realpath(repoPath);
    real = await realpath(lexical);
  } catch {
    return { error: "missing" };
  }
  if (!real.startsWith(root + sep)) return { error: "escape" };
  return { path: real };
}

/**
 * ripgrep's arguments for search_pattern, without the paths. The pattern goes
 * after `-e`, so a pattern such as `--pre=/bin/cat` is searched for, never read
 * as a flag; the caller appends `--` before the repo paths.
 */
export function rgArgs(opts: {
  pattern: string;
  pathGlob?: string;
  contextLines: number;
  maxResults: number;
}): string[] {
  const args = [
    "--json",
    "-C", String(opts.contextLines),
    "--max-count", String(opts.maxResults * 2), // per-file cap, we trim total later
  ];
  if (opts.pathGlob) args.push("--glob", opts.pathGlob);
  args.push("-e", opts.pattern);
  return args;
}

/**
 * Convert a simple glob pattern to a SQL LIKE pattern.
 *   *   → %  (within a path segment)
 *   **  → %  (any path depth)
 *   ?   → _  (single char)
 * A `**​/` collapses its trailing separator too, so `**​/*Test*` → `%Test%` rather than
 * `%/%Test%` — the latter would never match a root-level `FooTest.kt`. Literal `%`/`_`
 * are escaped first, and runs of adjacent wildcards collapse to a single `%`.
 */
export function globToLike(glob: string): string {
  // Map every wildcard to a NUL placeholder so a wildcard-`%` can't be conflated with
  // an escaped literal `%` (`\%`) when we collapse adjacent wildcards at the end.
  const W = "\x00";
  return glob
    .replace(/\\/g, "\\\\")      // escape literal backslashes first (LIKE's escape char);
                                 // otherwise a trailing `\` is a dangling escape (Postgres
                                 // 22025 error) and an interior `\` silently drops a char
    .replace(/%/g, "\\%")        // escape existing SQL wildcards
    .replace(/_/g, "\\_")
    .replace(/\*\*\//g, W)       // **/ absorbs the path separator
    .replace(/\*\*/g, W)         // bare ** → any depth
    .replace(/\*/g, W)           // * → within a segment
    .replace(/\x00+/g, "%")      // collapse runs of wildcards to one %
    .replace(/\?/g, "_");        // ? → single char
}
/**
 * The detect_changes tool body. A bad ref or failed git command comes back as an MCP
 * error, with the server's absolute repo path replaced by the repo name.
 */
export function detectChangesTool(
  args: { repo: string; ref?: string; side?: "base" | "head" },
  tracer?: DetectChangesTracer,
) {
  tracer?.setQuery(args.repo, args.ref, args.side);
  return inSnapshot(async () => {
    const repo = await getRepo(args.repo);
    if (!repo) return failure(repoNotFound(args.repo), tracer);
    if (!existsSync(repo.path)) return failure(treeMissing(args.repo), tracer);
    try {
      return jsonResponseWithTrace(await detectChanges(args.repo, { ref: args.ref, side: args.side, tracer }), tracer);
    } catch (err) {
      if (!(err instanceof DetectChangesError)) throw err;
      return failure(err.repoPath ? err.message.replaceAll(err.repoPath, args.repo) : err.message, tracer);
    }
  });
}

const TOOL_COUNT = 10;

/** The repo sync startServer runs, if any; read by list_repos, /health and the tree-missing answers. */
let activeSync: { sync: RepoSync; configErrors: string[] } | null = null;

/** The sync's own status entry for `repoName`, never an Object prototype key. */
function syncStatusOf(repoName: string) {
  const status = activeSync?.sync.status();
  return status && Object.hasOwn(status, repoName) ? status[repoName] : undefined;
}

/** What a tool says for a repo whose tree is not on this server (its clone failed). */
function treeMissing(repoName: string): string {
  const reason = syncStatusOf(repoName)?.reason;
  return `Source tree of ${repoName} is missing on this server${reason ? ` (sync failed: ${reason})` : ""}`;
}

/** A repo the sync lists whose clone is not on disk. */
function syncTreeMissing(repoName: string): boolean {
  return !!activeSync && !!syncStatusOf(repoName) && !existsSync(join(activeSync.sync.cloneDir, repoName));
}

/** What a tool says for a repo with no index row: a sync repo whose clone failed says so. */
function repoNotFound(repoName: string): string {
  if (syncTreeMissing(repoName)) return treeMissing(repoName);
  const sync = syncStatusOf(repoName);
  if (sync) {
    const reason = sync.reason;
    return `Repository ${repoName} is not indexed yet on this server${reason ? ` (sync failed: ${reason})` : ""}`;
  }
  return `Repository not found: ${repoName}`;
}

/** The answer when `repo` is given and names no indexed repo, else null. */
async function unknownRepo(repo: string | undefined, tracer?: { toJSON(): unknown }) {
  return repo && !(await getRepo(repo)) ? failure(repoNotFound(repo), tracer) : null;
}

type ToolResponse = { content: { type: "text"; text: string }[]; isError?: true };

function jsonResponse(data: unknown): ToolResponse {
  return textResponse(JSON.stringify(data, null, 2));
}

function textResponse(text: string): ToolResponse {
  return { content: [{ type: "text", text }] };
}

/** A call that could not be answered, with the protocol's error mark. "Nothing found" is an answer, not a failure. */
function failure(text: string, tracer?: { toJSON(): unknown }): ToolResponse {
  return { ...textResponse(text + maybeAppendTracePointer(tracer)), isError: true };
}

/** impact: the lookup, the traversals and the links are read from one snapshot of the index. */
export function impactTool(
  args: { qualified_name: string; repo?: string; line?: number; max_depth?: number; archetype_exclude?: Archetype[] },
  tracer?: ImpactTracer,
): Promise<ToolResponse> {
  const { qualified_name, repo, line, max_depth: maxDepth = 3, archetype_exclude: archetypeExclude } = args;
  tracer?.setQuery(qualified_name, maxDepth, repo);
  return inSnapshot(async () => {
    const unknown = await unknownRepo(repo, tracer);
    if (unknown) return unknown;
    try {
      const result = await analyzeImpact(qualified_name, { repo, line, maxDepth, tracer, archetypeExclude });
      if (!result) return textResponse(`No symbol found matching: ${qualified_name}` + maybeAppendTracePointer(tracer));
      return jsonResponseWithTrace(result, tracer);
    } catch (err) {
      if (!(err instanceof NoSymbolAtLineError)) throw err;
      return failure(err.message, tracer);
    }
  });
}

/**
 * symbol_context: the context of the symbol `qualified_name` means (see lookupSymbols), the
 * joined context when several share the name, or candidates and no context. Everything, links
 * included, is read from one snapshot of the index.
 */
export function symbolContextTool(args: { qualified_name: string; repo?: string; line?: number }): Promise<ToolResponse> {
  const { qualified_name, repo, line } = args;
  return inSnapshot(async () => {
    const unknown = await unknownRepo(repo);
    if (unknown) return unknown;
    try {
      const found = await lookupSymbols(qualified_name, { repo, line });
      if (!found) return textResponse(`No symbol found matching: ${qualified_name}`);
      return jsonResponse("candidates" in found ? found : await contextOf(found.matches));
    } catch (err) {
      if (!(err instanceof NoSymbolAtLineError)) throw err;
      return failure(err.message);
    }
  });
}

/**
 * The first match's `symbol` and the edges of all of them by kind, one row per edge. With
 * several matches also `overloads`, and on each row the `n` of the overload it belongs to.
 */
async function contextOf(matches: Target[]) {
  const [target] = matches;
  const edges = await Promise.all(
    matches.map(async (m) => {
      const [incoming, outgoing] = await Promise.all([getIncomingEdges(m.id), getOutgoingEdges(m.id)]);
      return { incoming, outgoing };
    }),
  );
  const joined = matches.length > 1;
  const rows = (of: (e: (typeof edges)[number]) => EdgeNeighbor[]) =>
    edges.flatMap((e, i) => (joined ? of(e).map((row) => ({ ...row, overload: i + 1 })) : of(e)));

  const [linked] = await attachLinks([target]);
  const buckets = edgeBuckets(rows((e) => e.incoming), rows((e) => e.outgoing));
  const linkedBuckets = Object.fromEntries(
    await Promise.all(Object.entries(buckets).map(async ([k, v]) => [k, await attachLinks(v)] as const)),
  );
  return {
    symbol: {
      name: target.name,
      qualified_name: target.qualified_name,
      kind: target.kind,
      file: `${target.repo_name}/${target.file_path}`,
      lines: `${target.start_line}-${target.end_line}`,
      signature: target.signature,
      visibility: target.visibility,
      ...(linked.github_url ? { commit: linked.commit, github_url: linked.github_url } : {}),
    },
    ...(joined
      ? { overloads: matches.map((m, i) => ({ ...overloadOf(m, i), callers: callerCount(edges[i].incoming) })) }
      : {}),
    ...linkedBuckets,
  };
}

/** file_outline: a file's symbols as a tree, read from one snapshot of the index. */
export function fileOutlineTool({ repo: repoName, path: filePath }: { repo: string; path: string }) {
  return inSnapshot(async () => {
    if (!(await getRepo(repoName))) return failure(repoNotFound(repoName));
    const [file] = await sql<{ id: string }[]>`
      SELECT f.id FROM ci_files f
      JOIN ci_repos r ON r.id = f.repo_id
      WHERE r.name = ${repoName} AND f.path = ${filePath}
    `;
    if (!file) return failure(`File not found: ${repoName}/${filePath}`);

    const symbols = await getSymbolsByFile(file.id);
    const tree = symbols
      .filter((s) => !s.parent_id)
      .map((parent) => ({
        ...parent,
        children: symbols.filter((s) => s.parent_id === parent.id),
      }));

    return jsonResponse(tree);
  });
}

/** How `symbol_context` and `impact` read `qualified_name` (see lookupSymbols). */
const LOOKUP_TEXT =
  "When no symbol has exactly that qualified name, it takes the symbols whose qualified name ends with it at a `.` or `/`, else those whose name is its last `.`-segment; a class matched together with its own constructors answers as the class. " +
  "It returns JSON `candidates` (at most 10, with `total` and a `note`) and nothing else when the matches have several qualified names, when the same one is in several repos, or when a query with a `.` matches by its last segment only. Each candidate has the number of `overloads` that share its name. Call the same tool again as the `note` says, with a candidate's qualified_name, and with `repo` when that name is in several repos. ";
const LINE_ARG =
  "Only the overloads that start on this line, as `overloads` lists them, in any file: usually one, but several give a joined answer. An error lists the lines there are when none does; ignored when the answer is `candidates`";

function createServer(): McpServer {
const server = new McpServer({
  name: "yggdrasil",
  version: "0.1.0",
});

server.tool(
  "search",
  "Search for code symbols across indexed repositories using hybrid text + semantic search. " +
    "Results from a github.com repo carry `commit` and `github_url`: cite the link as given, never build one.",
  {
    query: z.string().describe("Natural language query or symbol name"),
    repo: z.string().optional().describe("Filter to a specific repository"),
    kind: z.string().optional().describe("Filter by symbol kind: class, method, function, interface, enum"),
    language: z.string().optional().describe("Filter by language: java, kotlin, typescript"),
    limit: z.number().optional().describe("Max results (default 10)"),
    trace: z.boolean().optional().describe("If true, attach a trace pointer URL to the response"),
  },
  async ({ query, repo, kind, language, limit, trace }) => {
    const tracer = gateTracer(trace, () => new SearchTracer());
    tracer?.setQuery(query, { repo, kind, language });
    const unknown = await unknownRepo(repo, tracer);
    if (unknown) return unknown;
    const results = await hybridSearch(query, { repo, kind, language, limit, tracer });
    return jsonResponseWithTrace(await attachLinks(results), tracer);
  },
);

server.tool(
  "symbol_context",
  "Get full context for a symbol: callers, callees, inheritance, overrides (ancestor methods it overrides) and overridden_by (its implementations), file location. " +
    "Pass a qualified name. A TypeScript one is `<module>.<name>`, a class member's `<module>.<Class>.<member>`, where the module is the file path from the repo root without its extension and with every other `.` replaced by `_` (e.g. `src/hooks/useFoo.useFoo`). " +
    LOOKUP_TEXT +
    "When several symbols share the qualified name (overloads, but also for example a property and a function, same-named local variables, or top-level declarations of one package in several files; each has its `kind` in `overloads`), the answer covers them all: `overloads` lists each with its number `n`, kind, file, line, signature and `callers` (how many different symbols call it), `symbol` is the first of them, and each row in the other lists has `overload`, the `n` it belongs to. A call from one overload to another is listed. " +
    "Pass `line` to keep only the overloads that start on that line: usually one. Several on the same line, also in different files, are still answered together. " +
    "The symbol and each neighbour from a github.com repo carry `commit` and `github_url`: cite the link as given, never build one. The entries in `overloads` carry none: call again with `line`, and `symbol` has the link (of the first one, when several start on that line).",
  {
    qualified_name: z.string().describe("Qualified symbol name; a suffix or bare name falls back as described above"),
    repo: z.string().optional().describe("Filter to a specific repository"),
    line: z.number().int().optional().describe(LINE_ARG),
  },
  async (args) => symbolContextTool(args),
);

server.tool(
  "impact",
  "Analyze blast radius: what code is transitively affected if this symbol changes? Each result is tagged with an archetype (controller/service/mapper/dto/entity/repository/test/config/util/builder/exception/other) so the agent can filter or prioritize. `archetype_counts` shows the pre-filter distribution. " +
    LOOKUP_TEXT +
    "When several symbols share the qualified name (overloads, but also for example a property and a function, same-named local variables, or top-level declarations of one package in several files; each has its `kind` in `overloads`), the answer joins them: `overloads` lists each with its number `n`, kind, file, line, signature and `affected` (the size of its own blast radius), `affected_total` is the number of different symbols affected, and each entry in `affected` has `overloads`, the `n` of each overload that reaches it. These counts are taken before `archetype_exclude`, and the overloads themselves are not in the list. An entry's depth, confidence, edge_kind, resolution and via describe one path only: each overload's shortest path to it is taken, and of those the strongest is shown (any other edge before an import, then the highest confidence). Longer paths and the other overloads' paths are not shown; `line` shows the shortest path from the overloads on that line. " +
    "Pass `line` to keep only the overloads that start on that line: usually one. Several on the same line, also in different files, are still joined. The answer with `line` also lists the other overloads that call those, so it can be larger than their count in the joined answer. " +
    "Java and Kotlin constructor calls (`new Foo()`, `Foo()`) are not in the graph: a constructor's own name gives 0, and its class shows who imports or extends it, not who creates one. Use `search_pattern` to find those.",
  {
    qualified_name: z.string().describe("Qualified symbol name; a suffix or bare name falls back as described above"),
    repo: z.string().optional().describe("Filter to a specific repository"),
    line: z.number().int().optional().describe(LINE_ARG),
    max_depth: z.number().optional().describe("Max traversal depth (default 3)"),
    archetype_exclude: z
      .array(z.enum(ARCHETYPES))
      .optional()
      .describe(
        "Drop entries whose archetype is in this list. Common: ['test'] to skip test fixtures, ['test','controller'] to skip thin controllers too.",
      ),
    trace: z.boolean().optional().describe("If true, attach a trace pointer URL to the response"),
  },
  async ({ trace, ...args }) => impactTool(args, gateTracer(trace, () => new ImpactTracer())),
);

server.tool(
  "detect_changes",
  "Given a git diff or commit range, identify which symbols changed and what calls them. " +
    "For a PR review, index the PR's base and pass ref 'base...head': the old-side hunk lines are matched against the base's symbols, so you get the callers of what the PR changes (side 'base'). " +
    "A class, interface, enum or object a change falls in is kept in changedSymbols only when a hit lies in its header or primary constructor, a field or stored property, an init/static block, a Kotlin secondary constructor, an enum entry, a member without a body, or a class-body node the rule does not classify (keptContainers names the kind); when every hit lies in methods, Java constructors, nested classes, computed properties, comments or blank lines, it moves to droppedContainers. If that leaves a file with no changed symbol, the innermost container stays (reason 'floor'). " +
    "affectedSymbols carry edge_kind, resolution and changed_symbols (every changed symbol that reaches the entry); calls/overrides sort above imports. Check `warnings` for an index at the wrong commit or with other content than the matched side.",
  {
    repo: z.string().describe("Repository name"),
    ref: z
      .string()
      .optional()
      .describe("Git ref or range: 'a...b' (base = merge-base), 'a..b' (base = a), 'X^!' (X's parent vs X), 'a' (a vs working tree). Default: working tree vs HEAD, staged and unstaged"),
    side: z
      .enum(["base", "head"])
      .optional()
      .describe("Which side of the diff the index holds. Default: 'base' when the index's last commit is the diff's base (for a single ref, only when HEAD has moved off it), else 'head'. An automatic 'base' becomes 'head' when the indexed content of the diff's files differs from the base and matches the head; it stays 'base' when it matches neither"),
    trace: z.boolean().optional().describe("If true, attach a trace pointer URL to the response"),
  },
  async ({ repo, ref, side, trace }) =>
    detectChangesTool({ repo, ref, side }, gateTracer(trace, () => new DetectChangesTracer())),
);

server.tool(
  "analyze_ticket",
  "Analyze a ticket: search for relevant symbols, then bundle each one's context (callers/callees/inheritance) + blast radius + affected tests into a single structured response. Pure orchestration over search/symbol_context/impact — one round-trip instead of 5–10. Pass the ticket title + description as `ticket`.",
  {
    ticket: z.string().describe("Ticket text — title + description (the full natural-language ticket the agent is triaging)"),
    repo: z.string().optional().describe("Filter to a specific repository"),
    top_k: z.number().optional().describe("How many candidate symbols to expand with full context (default 5)"),
    max_depth: z.number().optional().describe("Blast-radius traversal depth per candidate (default 2 — kept lower than `impact` since K candidates are expanded)"),
  },
  async ({ ticket, repo, top_k, max_depth }) =>
    inSnapshot(async () =>
      (await unknownRepo(repo)) ?? jsonResponse(await analyzeTicket(ticket, { repo, topK: top_k, maxDepth: max_depth })),
    ),
);

server.tool(
  "file_outline",
  "List all symbols in a file with their hierarchy, signatures, and line numbers",
  {
    repo: z.string().describe("Repository name"),
    path: z.string().describe("File path relative to repo root"),
  },
  async ({ repo, path }) => fileOutlineTool({ repo, path }),
);

server.tool(
  "read_source",
  "Read the source code of an indexed file. Use after search/impact to inspect the actual code. " +
    "For a repo on github.com the answer starts with `commit:` and `github_url:` lines: the link names the commit whose lines are shown; cite it as given.",
  {
    repo: z.string().describe("Repository name"),
    path: z.string().describe("File path relative to repo root"),
    start_line: z.number().int().optional().describe("Start line (1-based, default: beginning)"),
    end_line: z.number().int().optional().describe("End line (1-based, default: end of file)"),
  },
  async ({ repo: repoName, path: filePath, start_line, end_line }) => {
    const [repoRow] = await sql<{ path: string }[]>`
      SELECT path FROM ci_repos WHERE name = ${repoName}
    `;
    if (!repoRow) return failure(repoNotFound(repoName));
    if (!existsSync(repoRow.path)) return failure(treeMissing(repoName));

    const resolved = await realSourcePath(repoRow.path, filePath);
    // Report the caller-supplied relative path, never the absolute server path.
    if ("error" in resolved) {
      return failure(
        resolved.error === "escape"
          ? `Path escapes repository: ${filePath}`
          : `File not found: ${repoName}/${filePath}`,
      );
    }
    const file = Bun.file(resolved.path);
    if (!await file.exists()) return failure(`File not found: ${repoName}/${filePath}`);

    const source = await file.text();
    const lines = source.split("\n");
    // A final newline ends the last line; it does not start another one.
    if (lines.length > 0 && lines.at(-1) === "") lines.pop();

    const start = Math.max(1, start_line ?? 1);
    if (end_line !== undefined && end_line < start) {
      return failure(`end_line ${end_line} is before start_line ${start}`);
    }
    if (start > lines.length) {
      return failure(`Line ${start} is past the end of ${repoName}/${filePath} (${lines.length} lines)`);
    }
    const end = Math.min(lines.length, end_line ?? lines.length);
    const slice = lines.slice(start - 1, end);

    // Return with line numbers for easy reference
    const numbered = slice.map((line, i) => `${start + i}: ${line}`).join("\n");
    // The link is built from the working tree's own HEAD, so it names the commit
    // whose lines are shown even while a sync has moved past the index.
    const base = await githubBaseFor(repoRow.path);
    const commit = base ? await headCommit(repoRow.path) : null;
    if (!base || !commit) return textResponse(numbered);
    const rel = relative(resolve(repoRow.path), resolveSourcePath(repoRow.path, filePath)!).split(sep).join("/");
    const url = githubBlobUrl(base, commit, rel, start, end);
    return textResponse(`commit: ${commit}\ngithub_url: ${url}\n\n${numbered}`);
  },
);

server.tool(
  "list_repos",
  "List all indexed repositories with their stats (incl. embedding coverage)",
  {},
  async () => {
    const rows = await listReposWithStats();
    if (!activeSync) return jsonResponse(rows);
    // Each listed repo carries its sync state; one whose first clone failed has no row yet.
    const status = activeSync.sync.status();
    const merged: object[] = rows.map((r) => (status[r.name] ? { ...r, sync: status[r.name] } : r));
    for (const [name, sync] of Object.entries(status)) {
      if (!rows.some((r) => r.name === name)) merged.push({ name, sync });
    }
    return jsonResponse(merged);
  },
);

server.tool(
  "search_pattern",
  "Search for a text or regex pattern across indexed source files. Use for finding usage patterns like .last(), @OneToMany, BigDecimal.ZERO that symbol-based search misses.",
  {
    pattern: z.string().describe("Text or regex pattern to search for"),
    repo: z.string().optional().describe("Filter to a specific repository (default: all indexed repos)"),
    path_glob: z.string().optional().describe("Filter files by glob pattern (e.g. '*.kt', 'src/main/**')"),
    max_results: z.number().optional().describe("Max matches to return (default 20)"),
    context_lines: z.number().optional().describe("Lines of context before/after each match (default 2)"),
    trace: z.boolean().optional().describe("If true, attach a trace pointer URL to the response"),
  },
  async ({ pattern, repo, path_glob, max_results = 20, context_lines = 2, trace }) => {
    const tracer = gateTracer(trace, () => new PatternTracer());
    tracer?.setQuery({
      pattern,
      ...(repo !== undefined ? { repo } : {}),
      ...(path_glob !== undefined ? { pathGlob: path_glob } : {}),
      maxResults: max_results,
      contextLines: context_lines,
    });

    let repos: { name: string; path: string }[];
    if (repo) {
      const r = await getRepo(repo);
      if (!r) return failure(repoNotFound(repo), tracer);
      if (!existsSync(r.path)) return failure(treeMissing(repo), tracer);
      repos = [r];
    } else {
      repos = await listRepos();
    }
    // A repo whose tree is missing (clone failed) is left out and named, not handed to rg.
    // So is a sync repo with no index row yet whose first clone failed.
    const unindexedSync = repo || !activeSync
      ? []
      : Object.keys(activeSync.sync.status()).filter((n) => !repos.some((r) => r.name === n) && syncTreeMissing(n));
    const missingTrees = [
      ...repos.filter((r) => !existsSync(r.path)).map((r) => r.name),
      ...unindexedSync,
    ].map(treeMissing);
    repos = repos.filter((r) => existsSync(r.path));
    const missingNote = missingTrees.length > 0 ? `\n${missingTrees.join("\n")}` : "";
    if (repos.length === 0) {
      return missingTrees.length > 0
        ? failure(missingTrees.join("\n"), tracer)
        : textResponse("No indexed repositories found" + maybeAppendTracePointer(tracer));
    }

    const args = rgArgs({ pattern, pathGlob: path_glob, contextLines: context_lines, maxResults: max_results });
    // Capture invocation BEFORE appending repo paths so the trace stays compact.
    tracer?.setInvocation(args, repos.map((r) => r.name));
    args.push("--", ...repos.map(r => r.path));

    const tRgStart = performance.now();
    const proc = Bun.spawn(["rg", ...args], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    await proc.exited;
    tracer?.recordTiming("rg", performance.now() - tRgStart);

    // Exit code 1 = no matches (not an error)
    if (proc.exitCode !== 0 && proc.exitCode !== 1) {
      return failure(`ripgrep error (exit ${proc.exitCode}): ${stderr.trim()}`, tracer);
    }

    const matches: {
      repo: string;
      path: string;
      line: number;
      content: string;
      context_before: string[];
      context_after: string[];
    }[] = [];

    // Pre-sort by path length descending for correct longest-prefix match
    const repoPaths = repos
      .map(r => [r.path, r.name] as const)
      .sort((a, b) => b[0].length - a[0].length);

    const repoNameForFilePath = (filePath: string): string => {
      const repoEntry = repoPaths.find(([rp]) => filePath.startsWith(rp));
      return repoEntry?.[1] ?? "unknown";
    };

    const lines = stdout.split("\n");
    const tParseStart = performance.now();
    let pendingContext: string[] = [];
    let currentMatch: typeof matches[0] | null = null;
    let preTrimMatchCount = 0;
    let i = 0;

    // Phase 1: collect up to max_results matches; break on cap (original fast path).
    for (; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }

      if (msg.type === "context") {
        const text = msg.data?.lines?.text?.trimEnd() ?? "";
        if (currentMatch) currentMatch.context_after.push(text);
        else pendingContext.push(text);
      } else if (msg.type === "match") {
        preTrimMatchCount += 1;
        const filePath: string = msg.data?.path?.text ?? "";
        const repoName = repoNameForFilePath(filePath);
        tracer?.incrementRepoMatch(repoName);

        if (currentMatch) {
          matches.push(currentMatch);
          currentMatch = null;
          if (matches.length >= max_results) { i++; break; }
        }
        const repoEntry = repoPaths.find(([rp]) => filePath.startsWith(rp));
        const relPath = repoEntry ? filePath.slice(repoEntry[0].length + 1) : filePath;
        currentMatch = {
          repo: repoName,
          path: relPath,
          line: msg.data?.line_number ?? 0,
          content: (msg.data?.lines?.text ?? "").trimEnd(),
          context_before: [...pendingContext],
          context_after: [],
        };
        pendingContext = [];
      } else if (msg.type === "end" || msg.type === "begin") {
        if (currentMatch) {
          matches.push(currentMatch);
          currentMatch = null;
          if (matches.length >= max_results) { i++; break; }
        }
        pendingContext = [];
      }
    }
    if (currentMatch && matches.length < max_results) matches.push(currentMatch);

    // Phase 2: when tracing, scan remaining lines to count any uncounted matches.
    // Cheap substring prefilter avoids JSON.parse on context/begin/end events.
    if (tracer) {
      for (; i < lines.length; i++) {
        const line = lines[i];
        if (!line.startsWith('{"type":"match"')) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type !== "match") continue;
        preTrimMatchCount += 1;
        tracer.incrementRepoMatch(repoNameForFilePath(msg.data?.path?.text ?? ""));
      }
    }

    tracer?.recordTiming("parse", performance.now() - tParseStart);
    tracer?.setTotals(preTrimMatchCount, matches.length, preTrimMatchCount > matches.length);

    if (matches.length === 0) {
      return textResponse(`No matches found for pattern: ${pattern}` + missingNote + maybeAppendTracePointer(tracer));
    }
    return jsonResponseWithTrace(
      { pattern, total_matches: matches.length, matches, ...(missingTrees.length > 0 ? { missing_trees: missingTrees } : {}) },
      tracer,
    );
  },
);

server.tool(
  "list_files",
  "List files in an indexed repository, optionally filtered by directory and glob pattern.",
  {
    repo: z.string().describe("Repository name"),
    path: z.string().optional().describe("Directory path within repo (default: root)"),
    pattern: z.string().optional().describe("Glob filter (e.g. '*.kt', '**/*Test*')"),
    limit: z.number().optional().describe("Max files to return (default 200)"),
  },
  async ({ repo: repoName, path: dirPath, pattern: globPattern, limit = 200 }) => {
    if (!(await getRepo(repoName))) return failure(repoNotFound(repoName));
    const dirFilter = dirPath
      ? sql`AND f.path LIKE ${(dirPath.endsWith("/") ? dirPath : dirPath + "/") + '%'}`
      : sql``;
    const globFilter = globPattern
      ? sql`AND f.path LIKE ${globToLike(globPattern)}`
      : sql``;

    const files = await sql<{ path: string; language: string }[]>`
      SELECT f.path, f.language
      FROM ci_files f JOIN ci_repos r ON r.id = f.repo_id
      WHERE r.name = ${repoName} ${dirFilter} ${globFilter}
      ORDER BY f.path
      LIMIT ${limit}
    `;

    if (files.length === 0) {
      return textResponse(`No files found in repo "${repoName}" with the given filters`);
    }

    return jsonResponse({
      repo: repoName,
      total_files: files.length,
      truncated: files.length === limit,
      files,
    });
  },
);

return server;
}

// --- Start server ---

/**
 * One condition the pod needs before it takes traffic. /api/ready latches: each
 * check is retried until it first passes, then never called again, and once
 * every check has passed /api/ready answers 200 for the life of the process.
 */
export interface ReadinessCheck {
  /** What /api/ready says while the check has not passed, e.g. "database unreachable". */
  reason: string;
  /** Resolves true once satisfied. A throw or rejection counts as not yet and goes to the log. */
  passed: () => Promise<boolean>;
}

export interface LatchedReadiness {
  /** Start retrying every check; returns at once. */
  start(): void;
  /** Stop retrying (shutdown). */
  stop(): void;
  /** `[]` once every check has passed; otherwise the reasons, "starting" before a check's first attempt ends. */
  reasons(): string[];
}

/**
 * Retry each check until it first passes, each attempt bounded by
 * `attemptTimeoutMs`, with `pauseMs` between attempts. An attempt that times out
 * is not abandoned: the next one starts only after it settles, so a stuck check
 * never has more than one call in flight.
 */
export function latchedReadiness(
  checks: ReadinessCheck[],
  opts: { attemptTimeoutMs: number; pauseMs: number },
): LatchedReadiness {
  const state: (string | null)[] = checks.map(() => "starting");
  let stopped = false;

  async function retry(check: ReadinessCheck, i: number) {
    while (!stopped) {
      let call: Promise<boolean>;
      try {
        call = Promise.resolve(check.passed());
      } catch (e) {
        call = Promise.reject(e);
      }
      const settled = call.then(
        () => {},
        () => {},
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timeout">((r) => {
        timer = setTimeout(() => r("timeout"), opts.attemptTimeoutMs);
      });
      let outcome: boolean | "timeout";
      try {
        outcome = await Promise.race([call, timedOut]);
      } catch (e) {
        console.error(`[yggdrasil] readiness: ${check.reason}:`, e);
        outcome = false;
      } finally {
        clearTimeout(timer);
      }
      if (outcome === true) {
        state[i] = null;
        return;
      }
      if (outcome === "timeout") {
        console.error(`[yggdrasil] readiness: ${check.reason}: no answer within ${opts.attemptTimeoutMs} ms`);
      }
      state[i] = check.reason;
      await Promise.all([settled, Bun.sleep(opts.pauseMs)]);
    }
  }

  return {
    start() {
      checks.forEach((check, i) =>
        retry(check, i).catch((e) => console.error("[yggdrasil] readiness: retry loop failed:", e)),
      );
    },
    stop() {
      stopped = true;
    },
    reasons() {
      return [...new Set(state.filter((r): r is string => r !== null))];
    },
  };
}

/**
 * PR 1's boot check: one `SELECT 1` on the server's own pool answers. A timed-out
 * query stays on its pool connection until postgres.js gives up on it: the
 * connect timeout (10 s) for a server that never answers the handshake, TCP
 * keepalive for a socket that dies mid-query. The latch keeps it to one at a time.
 */
export const databaseAnswers: ReadinessCheck = {
  reason: "database unreachable",
  passed: async () => {
    await sql`SELECT 1`;
    return true;
  },
};

/** Readiness check pacing: each attempt bounded, then a pause before the next. */
export const READY_ATTEMPT_TIMEOUT_MS = 2_000;
export const READY_RETRY_PAUSE_MS = 1_000;

/** The body and status /api/ready answers with. */
export function readinessResponse(readiness: LatchedReadiness): Response {
  let reasons: string[];
  try {
    reasons = readiness.reasons();
  } catch (e) {
    console.error("[yggdrasil] readiness:", e);
    reasons = ["readiness check failed"];
  }
  return reasons.length === 0
    ? Response.json({ status: "ready" })
    : Response.json({ status: "not ready", reasons }, { status: 503 });
}

/** SIGTERM is the orderly stop; the other two keep the shell's 128 + signal number. */
const EXIT_CODES = { SIGTERM: 0, SIGINT: 130, SIGHUP: 129 } as const;
/** Exit code when a repeated signal cuts the shutdown short. */
const FORCED_EXIT_CODE = 1;
/** A second signal sooner than this is a duplicate of the first, not a second Ctrl-C. */
const REPEATED_SIGNAL_MS = 1_000;

/**
 * Start the HTTP server: MCP on /mcp, liveness on /api/live, readiness on
 * /api/ready (latched: 200 once every check in `readinessChecks` has passed once),
 * traces on /api/trace/<id>. SIGTERM, SIGINT and SIGHUP stop the server (cutting
 * open MCP streams), terminate the sync's git commands, end the pool and exit with
 * `EXIT_CODES`. A signal repeated after `REPEATED_SIGNAL_MS` exits at once.
 *
 * `repoSync` (default: from `YGGDRASIL_REPOS`, none when unset) starts after the
 * port is bound; readiness then also waits until every listed repo has settled once.
 */
export function startServer(
  opts: { readinessChecks?: ReadinessCheck[]; repoSync?: { sync: RepoSync; configErrors: string[] } | null } = {},
) {
  activeSync = opts.repoSync !== undefined ? opts.repoSync : repoSyncFromEnv();
  const checks = [...(opts.readinessChecks ?? [databaseAnswers]), ...(activeSync ? [activeSync.sync.readinessCheck] : [])];
  const readiness = latchedReadiness(checks, {
    attemptTimeoutMs: READY_ATTEMPT_TIMEOUT_MS,
    pauseMs: READY_RETRY_PAUSE_MS,
  });
  // Create a new McpServer + transport per session so multiple clients can connect
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();

  const httpServer = Bun.serve({
    hostname: HOST,
    port: PORT,
    // Bun's default (10 s) cuts any tool call slower than that. The MCP SDK writes
    // an SSE keepalive every 15 s, which resets this timer, so it must exceed 15.
    idleTimeout: 60,
    // Never serve Bun's dev error page (stack, paths, message) on an unexpected throw.
    development: false,
    error(e) {
      console.error("[yggdrasil] request failed:", e);
      return Response.json({ error: "internal error" }, { status: 500 });
    },
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === "/health") {
        if (!activeSync) return Response.json({ status: "ok", tools: TOOL_COUNT });
        return Response.json({
          status: "ok",
          tools: TOOL_COUNT,
          repos: activeSync.sync.status(),
          ...(activeSync.configErrors.length > 0 ? { repo_config_errors: activeSync.configErrors } : {}),
        });
      }

      if (url.pathname === "/api/live") {
        return Response.json({ status: "alive" });
      }

      if (url.pathname === "/api/ready") {
        return readinessResponse(readiness);
      }

      if (url.pathname.startsWith("/api/trace/")) {
        const id = url.pathname.slice("/api/trace/".length);
        const trace = defaultTraceStore().get(id);
        if (!trace) {
          return Response.json({ detail: "trace not found or expired" }, { status: 404 });
        }
        return Response.json(trace);
      }

      if (url.pathname !== "/mcp") {
        return new Response("Not found", { status: 404 });
      }

      // A session id the server does not know (expired, or from before a restart)
      // gets 404, as the MCP spec says, so the client starts a new session.
      const sessionId = req.headers.get("mcp-session-id");
      if (sessionId) {
        const existing = sessions.get(sessionId);
        if (!existing) {
          return Response.json(
            { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null },
            { status: 404 },
          );
        }
        return existing.handleRequest(req);
      }

      // New session: create fresh server + transport
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, transport);
        },
      });

      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };

      const server = createServer();
      await server.connect(transport);

      return transport.handleRequest(req);
    },
  });

  let stoppingSince: number | null = null;
  const shutdown = async (signal: keyof typeof EXIT_CODES) => {
    if (stoppingSince !== null) {
      // A signal to the whole process group reaches a server under `bun run` twice.
      if (performance.now() - stoppingSince < REPEATED_SIGNAL_MS) return;
      console.log(`[yggdrasil] ${signal} again: exiting without waiting`);
      process.exit(FORCED_EXIT_CODE);
    }
    stoppingSince = performance.now();
    console.log(`[yggdrasil] ${signal}: stopping`);
    try {
      // First, and before any await: git runs in its own process groups, so nothing
      // else ends it. No new sync run starts; one in flight commits within the 5 s
      // below, or its connection is cut and Postgres rolls it back, lock included.
      activeSync?.sync.stop();
      readiness.stop();
      // `true` closes active connections too, so a client's open MCP stream
      // does not hold the stop.
      await httpServer.stop(true);
      await sql.end({ timeout: 5 });
    } catch (e) {
      console.error("[yggdrasil] shutdown error:", e);
    } finally {
      process.exit(EXIT_CODES[signal]);
    }
  };
  for (const signal of Object.keys(EXIT_CODES) as (keyof typeof EXIT_CODES)[]) {
    process.on(signal, () => void shutdown(signal));
  }

  console.log(`[yggdrasil] ${tlsLogLine([...dbTlsNotes])}`);
  console.log(`[yggdrasil] MCP server listening on http://${httpServer.hostname}:${httpServer.port}/mcp`);
  readiness.start();
  activeSync?.sync.start();
  return httpServer;
}

// Only bind the port when run as the entry point — importing this module (e.g. in
// tests, to exercise pure helpers like resolveSourcePath) must not start the server.
if (import.meta.main) {
  startServer();
}
