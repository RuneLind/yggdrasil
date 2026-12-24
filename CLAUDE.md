# Yggdrasil — Code Intelligence Engine

Indexes codebases into a searchable knowledge graph with symbol extraction, call graph traversal, and blast radius analysis. Exposes tools via MCP for AI coding agents.

Named after the Norse world tree connecting all realms — companion to [Muninn](../muninn) (memory) and [Huginn](../huginn) (knowledge search).

## Stack

- **Runtime:** Bun
- **Language:** TypeScript
- **Database:** PostgreSQL + pgvector (tables prefixed `ci_`)
- **Parsing:** web-tree-sitter (WASM — Java, Kotlin, TypeScript; `.js`/`.jsx` parse under the `tsx` grammar)
- **Embeddings:** Configurable (default: Xenova/multilingual-e5-small, 384 dims)
- **Protocol:** MCP (streamable-http)

## Running

```bash
bun install
bun run db:migrate          # Apply schema
bun run index <repo-path>   # Index a codebase (parses, extracts symbols, embeds)
bun run index --no-embed <repo-path>   # Skip embedding for fast iteration
bun run embed               # Backfill embeddings for any symbols missing one
bun run eval:callers --repo <name>      # Java/Kotlin callers vs the IntelliJ fixture
bun run eval:ts-callers --repo <name>   # TypeScript callers vs the compiler fixture (melosys-web)
bun run check:stability <db-url> <repo-path> <qualified-name>   # impact polled through index runs, on a throwaway database
bun run dev                 # MCP server with --watch
bun run start               # MCP server (production)
bun scripts/nais-entrypoint.ts   # container entrypoint: adopt DB_URL, migrate, check ledger, serve
```

Server env: `YGGDRASIL_DB_POOL_MAX` (default `10`), `YGGDRASIL_HOST` (default `127.0.0.1`), `YGGDRASIL_PORT` (default `9130`), `YGGDRASIL_OFFLINE_MODELS=1` (no model downloads), `YGGDRASIL_MODEL_CACHE` (model cache dir), `YGGDRASIL_REPOS` (JSON list of public github.com repos the server clones and keeps indexed; unset = no sync, see README § Repo sync), `YGGDRASIL_CLONE_DIR` (default `/tmp/repos`), `YGGDRASIL_SYNC_INTERVAL_SECONDS` (default `600`). Probes: `/api/live`, `/api/ready` (latched, `latchedReadiness` in `src/mcp/server.ts`: 503 `starting`/`database unreachable` until one `SELECT 1` on the server's pool answers after boot, retried with each attempt bounded at 2 s and one in flight at a time; then 200 for the life of the process, no further query; add further latched `ReadinessCheck`s via `startServer({ readinessChecks })`). An unknown `mcp-session-id` gets 404. SIGTERM, SIGINT and SIGHUP terminate the sync's git process groups, stop the server (`stop(true)`), end the pool and exit 0, 130 and 129; a signal repeated within 1 s is ignored, a later one exits 1 at once.

## Architecture

```
source files → Tree-sitter AST → symbol extraction → import resolution
  → call graph edges → embeddings → Postgres (symbols + edges + vectors)
  → MCP server (search, symbol_context, impact, detect_changes, file_outline)
```

### Indexing pipeline

Steps 1 to 5 are one transaction under the repo's advisory lock (`indexRepo` → `inTransaction`; `ifLocked: "wait"` for the CLI, `"skip"` for the sync): readers see the old index until it commits, and a run that fails before the embeddings writes nothing. `sql` from `src/db/connection.ts` follows the open transaction through `AsyncLocalStorage`; `sql.begin` throws, use `inTransaction` or `inSnapshot`, and await every query inside them. The run runs `ANALYZE` on the `ci_*` tables after 50 and 500 changed files and before the edges from 50 on, which makes large runs wait for each other. `impact`, `symbol_context`, `detect_changes`, `analyze_ticket` and `file_outline` each read one `inSnapshot`.

1. **File discovery** — walk repo, filter by extension, skip unchanged (content hash)
2. **AST parsing** — web-tree-sitter WASM, per-language grammars
3. **Symbol extraction** — Tree-sitter Query API, extract classes/methods/functions/interfaces. A TypeScript file's `package_name` is its module (`tsModuleName`: path from the repo root, extension stripped, other `.` → `_`), so its qualified names are `src/hooks/useFoo.useFoo`; top-level `const x = () => …`/`= function …` is a `function`, a field bound to an arrow in a class declaration (local ones included) a `method`, not in a class expression, anonymous `export default class` or `abstract class` (abstract classes are not stored as classes; their ordinary methods are parentless methods); a declaration inside a function, arrow, function expression or method body is `is_local`
4. **Import resolution** — Java/Kotlin: `ci_import_map` → `imports` edges by dotted name. TypeScript (by file, no `imports` edges): Phase 1 stores `ci_ts_imports` (one row per binding; `imported_name` `default`, a name, or `*`) and `ci_ts_exports` (`local_name`, or `specifier` + `imported_name`; `exported_name` NULL for `export *`; `wrapped` for `X` in a default `hoc(X)`/`hoc(…)(X)`, which matches only a same-file symbol). Phase 2, before `rebuildEdges`, `rebuildTsBindings` rebuilds `ci_ts_bindings` repo-wide on every run that changed a file (symbol ids change on re-extract): (file, `role` `import`/`export`, name) → `target_symbol_id` or, for a namespace, `target_file_id`; only resolved names have a row. Relative specifiers resolve as `moduleResolution: bundler` (exact, `.ts`/`.tsx`/`.js`/`.jsx`, `index.*`; a directory specifier `./x/`, `.`, `..` only `index.*`; `resolveRelativeSpecifier`), re-exports at most 5 hops; a name one `export *` source exports resolves through it only, even when that export fails; one several sources export is ambiguous and unresolved unless every one reaches the same target (a failed path beside a target, hop-limit included, makes it ambiguous; none reaching one: the first source's failure); `export * from` a package or missing file provides no names; only class/function/enum/interface/type symbols are bind targets; packages and aliases stay unresolved
5. **Call graph** — Phase 1 stores call sites (`ci_call_sites`, owned by the outermost method/function/constructor containing the call inside its innermost class/interface/enum/object, else inside the next container out; `receiver_type`, `arg_types`/`arg_names` and `implicit_receiver_type` come from the one-pass AST scope walk in `src/indexer/scope-walk.ts`) and inheritance refs (`ci_inheritance_refs`). Phase 2 deletes and rebuilds every `calls`/`extends`/`implements`/`overrides` edge in the repo from those rows whenever a file changed or was removed, so incremental reindexes keep incoming cross-file edges. It resolves type names through member types (inherited ones included), imports (aliases included), the same package and wildcard imports, looks methods up the `extends`/`implements` hierarchy of the receiver's class (receiverless calls: the caller's class, then each enclosing class), keeps the arity-compatible (`min_params`..`max_params`), visible, non-overridden overloads, narrows them by argument types (`src/indexer/overloads.ts`), and tags each `calls` edge with `ci_edges.resolution` (`local`/`static`/`typed`/`chain`). `overrides` edges run from each method to every ancestor declaration it overrides and are built before calls. One-hop chains (`a.b().c()`, Kotlin `a.b.c()` through `receiver_site_id`) and identifiers inherited from a base class resolve last, through the step's or property's `declared_type`. TypeScript (`src/indexer/ts-calls.ts`, `src/indexer/ts-call-resolver.ts`) stores calls and JSX uses (`<Foo />`, `<Nav.Alert>`) as member chains with the same owner rule (module-level code, so module-level JSX constants and test `describe`/`it` callbacks, has none and is dropped) and module-level `X.p = Y` in `ci_ts_static_props`; Phase 2 resolves them in memory, inside `rebuildEdges`, from `ci_ts_bindings` (built first by `rebuildTsBindings`), never through the Java/Kotlin lookup: the head is an import (`static`) or a same-file top-level function/class (`local`), each further step a namespace's export or a static property of the symbol's file (`chain`), `this.m()` a method or arrow field declared directly in the caller's class, static from a static caller and instance from an instance one, only where `this` is that class: a class declaration's method, accessor, constructor or arrow field, or an arrow inside one (not an object literal's method, stored local; not a non-arrow `function` or generator, a class expression's or abstract class's method, a plain field initializer or a static block) (`local`); one edge per source, target and line, with the strongest tag (`static` > `local` > `chain`); a head declared by a parameter or local, calls on other variables, package imports and members of a symbol without a static property stay unresolved (no prefix fallback). No TS `extends`/`implements`. `EXTRACTOR_VERSION` in `src/indexer/index.ts` gates the index: an older stored `ci_repos.extractor_version` forces a full re-extract; a newer one makes `indexRepo` refuse (`ExtractorVersionAheadError`). Bump it whenever extraction output changes.
6. **Embeddings** — after the commit and without the lock, embed every symbol in the repo that doesn't have an embedding yet (qualified_name + signature + doc_comment, 384-dim). Idempotent; skip with `--no-embed` and backfill later via `bun run embed`. Without embeddings, semantic search is dead and any multi-word natural-language `search` query returns `[]`.

### MCP tools

| Tool | Purpose |
|------|---------|
| `search` | Hybrid search (FTS + semantic + name match via RRF); `commit` + `github_url` on results from a github.com repo. Optional `trace` arg → pointer-mode trace (see Tracing below) |
| `symbol_context` | 360-degree view: callers, callees, inheritance, overrides / overridden_by; `commit` + `github_url` on each item from a github.com repo. Names go through `lookupSymbols` (`src/search/lookup.ts`, shared with `impact`): exact, else suffix at `.`/`/`, else last-segment name; a constructor whose class also matches is left out; matches are grouped by repo and qualified name. One group → context; several, or a dotted query matched by name only → `{candidates, total, note}` (≤10 groups, each with `overloads`). A group of several symbols (overloads) gives `overloads` (`n`, kind, file, line, signature, distinct `callers`) and `overload: n` on each row; `line` keeps those starting on it in any file, so several can remain. One symbol keeps the plain shape. TypeScript callers: the top-level functions, methods and class-field arrows of any file (test files' top-level helpers included) that call or render the symbol through an import, a namespace chain or the same file; module-level and test `describe`/`it` callers and calls through variables are missing |
| `impact` | Blast radius with confidence scoring by depth. Same name lookup, candidates and `line` as `symbol_context`; several overloads give one joined answer: `overloads` (each with its own `affected` count), `affected_total`, and entries merged by `mergeBest` (`src/search/affected.ts`, also behind `detect_changes`) with `overloads: [n]`; the overloads are never listed or counted, and counts are pre-`archetype_exclude`. Java/Kotlin constructor calls are not in the graph. Follows dispatch through `overrides` edges: callers of an overridden method appear as `calls` with `via` naming it; impact of an interface method lists each implementation with `edge_kind = 'overrides'`. Each result carries the `edge_kind` and `resolution` of the edge that reached it and is tagged with an `archetype` (controller/service/mapper/dto/entity/repository/test/config/util/builder/exception/other) via name+path heuristics. Optional `archetype_exclude` arg trims noise; `archetype_counts` on the response shows the pre-filter distribution. |
| `detect_changes` | Git diff → changed symbols and their blast radius by symbol id (archetype, `edge_kind`, `resolution`, `changed_symbols`; calls/overrides above imports). `side: "base"` (review mode, default for a two-sided ref when `last_commit` is the diff's base, unless the diff's indexed content differs from the base and matches the head) matches old-side hunk ranges against an index of the base; `side: "head"` matches one bounding range per file over its new-side lines (old-side lines for a deletion-only hunk). The container rule (`src/search/container-rule.ts`) classifies each hit by the tree-sitter node of the class body it falls in, on the base file and, for added lines, the head file (with `side: "head"`, the head file only): header, stored field/property, init/static block, secondary constructor, enum entry, bodiless member or an unlisted node (`unknown`) keep the container (`keptContainers`); methods, Java constructors, nested classes, computed properties, comments and blank lines drop it (`droppedContainers`); a file left with no changed symbol keeps its innermost container (`floor`). Contract in README § detect_changes. |
| `analyze_ticket` | Ticket text → top candidate symbols, each bundled with caller/callee/inheritance context + blast radius + affected tests. One round-trip orchestration over `search`/`symbol_context`/`impact` (inherits archetype tagging). |
| `file_outline` | All symbols in a file with hierarchy |
| `read_source` | Read source code of an indexed file with line numbers; `commit` + `github_url` header lines for a github.com https repo; `end_line` clamped to the file, a range past its end or inverted is refused |
| `list_repos` | List indexed repositories with stats; with a repo sync each listed repo carries `sync`, and a sync repo never indexed appears as `{name, sync}` |
| `search_pattern` | Text/regex search across indexed source files (ripgrep); repos with a missing tree in `missing_trees` |
| `list_files` | List files in an indexed repo, filterable by glob |

A call that cannot be answered goes through `failure()` in `src/mcp/server.ts` (`isError: true`): unknown `repo` (every tool that takes one checks it, `repoNotFound`), missing file or tree, refused path or range, a `line` where nothing starts, bad ref, broken pattern. "Nothing found" and candidates are plain answers.

## Tracing

Pointer-mode tracing for the four pipeline tools (`search`, `impact`, `search_pattern`, `detect_changes`). When enabled, the tool result ends with a trailing `yggdrasil-trace-url: http://127.0.0.1:<port>/api/trace/<id>` line. The trace itself is held in an in-memory TTL store and fetched out-of-band via `GET /api/trace/<id>`. Mirrors huginn's pattern; consumed by muninn.

Per-tool trace coverage:

| Tool | Traced? | Schema variant | Why |
|------|---------|----------------|-----|
| `search` | yes | `TraceSearchV1` | Hybrid retrieval pipeline (FTS + semantic + name → RRF → final) |
| `impact` | yes | `TraceImpactV1` | BFS hop counts, confidence buckets, top results |
| `search_pattern` | yes | `TracePatternV1` | rg invocation, per-repo match counts, pre-trim totals |
| `detect_changes` | yes | `TraceDetectChangesV1` | Side and resolved base/head, warnings, diff stats, per-file symbol extraction, dropped containers, blast radius per changed symbol, affected count per edge kind |
| `analyze_ticket` | no (v1) | — | Composes already-traced primitives; pass `trace: true` to `search` / `impact` directly if needed. A typed `TraceAnalyzeTicketV1` variant can be added later. |
| `symbol_context`, `read_source`, `file_outline`, `list_files`, `list_repos` | no | — | Single-step deterministic queries; nothing to surface |

`TraceV1` is a discriminated union over the four variants plus a `TraceGenericV1` escape hatch (discriminator `shape: "generic"`) used for any future tool that ships before getting a typed shape.

Env flags:

| Variable | Default | Effect |
|----------|---------|--------|
| `YGGDRASIL_TRACE_POINTER` | off | Master switch. Set to `1` to enable any tracing (zero overhead when off). |
| `YGGDRASIL_TRACE_DEFAULT` | off | Set to `1` to record a trace on every traced tool call without callers passing `trace: true`. Requires the master switch. |
| `YGGDRASIL_TRACE_TTL_SECONDS` | `600` | How long stored traces are fetchable. |

Run with traces:

```bash
YGGDRASIL_TRACE_POINTER=1 YGGDRASIL_TRACE_DEFAULT=1 bun run dev
```

See `src/tracing/trace.ts` for the `TraceV1` union and per-tool tracer classes, and `src/tracing/trace-store.ts` for the store + pointer-line helper.

## Conventions

- Use `bun` not `node` — Bun loads .env automatically
- Use `postgres` npm package for DB (not Bun.sql), and only through `openPostgres` in `src/db/postgres-connection.ts` (it turns NAIS's `ssl*` URL parameters into a TLS config; a test pins that no other file in `src/`, `scripts/` or `tests/` calls `postgres(` or imports a value from `postgres` by a static import, `require("postgres")` or a string-literal `import("postgres")`; it does not catch subpath imports, template-literal dynamic imports or `createRequire`)
- A query that runs inside `inTransaction`/`inSnapshot` names its result columns, never `*` or `RETURNING *` (`REPO_COLUMNS` in `src/db/repos.ts`, `SYMBOL_COLUMNS` in `src/db/symbols.ts`): a migration that adds a column under a running server makes PostgreSQL refuse the prepared statement, and postgres.js's retry fails inside a transaction
- Use `web-tree-sitter` (WASM), not native `tree-sitter`
- Database tables prefixed with `ci_` (code intelligence)
- Embeddings: configurable model via EMBEDDING_MODEL env var (default 384-dim)
- All timestamps as `TIMESTAMPTZ` in DB

## Database

Uses the same PostgreSQL instance as Muninn (or standalone).

- URL: configured via `DATABASE_URL` in `.env`
- Schema: `db/migrations/` (numbered .sql files)
- Tables: `ci_repos`, `ci_files`, `ci_symbols`, `ci_edges`, `ci_import_map`, `ci_call_sites`, `ci_inheritance_refs`, `ci_ts_imports`, `ci_ts_exports`, `ci_ts_bindings`, `ci_ts_static_props`

## Configuration

Repos to index are passed via CLI or configured in `repos.json`:

```json
[
  {
    "name": "melosys-api",
    "path": "/Users/rune/source/nav/melosys-api",
    "languages": ["java", "kotlin"],
    "exclude": ["**/test/**", "**/build/**", "**/target/**"]
  }
]
```

## Module structure

```
src/
├── indexer/
│   ├── index.ts             — orchestrator (full + incremental)
│   ├── file-walker.ts       — discover + hash source files
│   ├── parser.ts            — tree-sitter setup + parse
│   ├── symbol-extractor.ts  — extract symbols from AST per language
│   ├── import-resolver.ts   — Java/Kotlin imports → edges; TS imports/exports → ci_ts_bindings
│   ├── call-graph.ts        — per-language dispatch; inheritance clauses
│   ├── kotlin-delegation.ts — finds delegating class bodies the Kotlin grammar misparses as lambdas
│   ├── scope-walk.ts        — one-pass scope walk: call sites with receiver/argument types
│   ├── overloads.ts         — argument-type narrowing among overloads
│   ├── ts-calls.ts          — TypeScript call sites + JSX uses as member chains; static property assignments
│   ├── ts-call-resolver.ts  — TypeScript calls edges through ci_ts_bindings
│   ├── edge-resolver.ts     — store call sites; rebuild calls + inheritance edges repo-wide
│   └── embedder.ts          — end-of-repo batch embedding (idempotent)
├── search/
│   ├── hybrid-search.ts     — RRF over FTS + semantic + name match
│   ├── lookup.ts            — name → symbols or candidates, shared by symbol_context and impact
│   ├── impact.ts            — blast radius traversal, joined over overloads
│   ├── affected.ts          — compareAffected + merging several blast radii (impact, detect_changes)
│   ├── links.ts             — attachLinks: commit + github_url on result rows
│   ├── archetype.ts         — name+path heuristics for arketype-tagging impact results
│   ├── analyze-ticket.ts    — ticket → candidate symbols + context bundle
│   ├── symbol-context.ts    — edge buckets for symbol_context / analyze_ticket
│   ├── detect-changes.ts    — git diff → affected symbols
│   └── container-rule.ts    — tree-sitter node kinds for detect_changes' container rule
├── sync/
│   ├── repo-sync.ts         — YGGDRASIL_REPOS sync: clone/fetch default branch, loop, settle state for /api/ready
│   └── from-env.ts          — builds the sync from YGGDRASIL_REPOS / YGGDRASIL_CLONE_DIR / YGGDRASIL_SYNC_INTERVAL_SECONDS
├── github-links.ts          — github.com blob links (`commit`, `github_url`) from a repo's origin remote; search/symbol_context links use `ci_files.link_commit` + `ci_repos.github_repo`
├── db/
│   ├── connection.ts        — postgres pool (built from DATABASE_URL at module load); `sql`, `inTransaction`, `inSnapshot`
│   ├── postgres-connection.ts — NAIS URL → postgres.js TLS options; DATABASE_URL || DB_URL
│   ├── repos.ts             — ci_repos CRUD
│   ├── files.ts             — ci_files CRUD
│   ├── symbols.ts           — ci_symbols CRUD + search
│   └── edges.ts             — ci_edges CRUD + traversal
├── mcp/
│   └── server.ts            — MCP server (streamable-http), probes, /api/trace/<id> endpoint
├── tracing/
│   ├── trace.ts             — Tracer + TraceV1 schema
│   └── trace-store.ts       — in-memory TTL trace store + pointer-line helper
├── embeddings.ts            — Xenova embedding generation
├── cli.ts                   — CLI entry point
└── config.ts                — repo configuration
```
