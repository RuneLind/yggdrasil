import { walkRepo } from "./file-walker.ts";
import { initParser, loadLanguage, parseSource, pgSafeSource, type SupportedLanguage } from "./parser.ts";
import { extractSymbols, buildQualifiedNames, toSymbolInserts, buildParentLinks } from "./symbol-extractor.ts";
import { extractCallGraph } from "./call-graph.ts";
import { storeImports, resolveImports, deleteImportEdges, storeTsModule, rebuildTsBindings } from "./import-resolver.ts";
import { storeCallGraph, rebuildEdges } from "./edge-resolver.ts";
import { embedSymbols } from "./embedder.ts";
import { warmupEmbeddings } from "../embeddings.ts";
import { getRepo, upsertRepo, updateRepoCommit, updateRepoExtractorVersion, updateRepoGithub } from "../db/repos.ts";
import {
  ensureFile, markFileIndexed, deleteFileData, deleteStaleFiles, setFilePackages,
  clearFileLink, setFileLink, setUnchangedFileLinks,
} from "../db/files.ts";
import { githubBaseFor } from "../github-links.ts";
import { insertSymbolsBatch, updateSymbolParents, getRepoSymbolCount } from "../db/symbols.ts";
import { inTransaction, sql } from "../db/connection.ts";
import type { RepoConfig } from "../config.ts";

/**
 * Version of what extraction stores per file; bump it when that output changes, and a
 * differing ci_repos.extractor_version re-extracts every file (content hashes alone don't).
 * A differing older stored version re-extracts; a newer one makes indexRepo refuse (ExtractorVersionAheadError).
 */
export const EXTRACTOR_VERSION = 12;

/** Whether a repo's stored extractor version forces a full re-extract. NULL (never gated) is stale. */
export function isExtractorVersionStale(
  stored: number | null,
  current: number = EXTRACTOR_VERSION,
): boolean {
  return stored !== current;
}

/** PostgreSQL's "undefined column" means a migration is missing; any other error is itself. */
function explainMissingColumn(e: unknown): unknown {
  if ((e as { code?: string } | null)?.code !== "42703") return e;
  return new Error(
    `The database schema is out of date: ${(e as Error).message}. Run \`bun run db:migrate\` and index again.`,
    { cause: e },
  );
}

/** The database was indexed by a newer extractor than this binary's; indexing would downgrade it. */
export class ExtractorVersionAheadError extends Error {
  constructor(repoName: string, stored: number) {
    super(
      `${repoName} was indexed with extractor version ${stored}, newer than this binary's ${EXTRACTOR_VERSION}: refusing to index it`,
    );
    this.name = "ExtractorVersionAheadError";
  }
}

export interface IndexResult {
  repoName: string;
  totalFiles: number;
  changedFiles: number;
  totalSymbols: number;
  totalEdges: number;
  /** Embeddings generated this call (not total coverage). 0 on incremental runs with no new symbols. */
  newEmbeddings: number;
  newEmbeddingFailures: number;
  durationMs: number;
}

export interface IndexOptions {
  /** Force full re-index: drop all existing data for this repo before indexing. */
  full?: boolean;
  /** Skip embedding generation (e.g. for fast iteration during development). */
  skipEmbeddings?: boolean;
  /** While another session indexes the repo: wait for it (default), or skip the run and return null. */
  ifLocked?: "wait" | "skip";
  /** Test seam: awaited inside the run's transaction, after Phase 1 has written every changed file's symbols. */
  afterExtract?: () => Promise<void>;
}

/** Extracted files after which a run refreshes the planner's statistics, to replan its own per-file queries. */
const ANALYZE_AFTER_FILES: ReadonlySet<number> = new Set([50, 500]);
/** A run with at least this many changed files refreshes them again before it rebuilds the edges. */
const ANALYZE_BEFORE_EDGES_FROM = 50;
const ANALYZE_WAIT_LOG_MS = 2_000;

/** Every table an index run writes, in the one order each run locks them in, so two runs cannot deadlock. */
const INDEX_TABLES = [
  "ci_repos", "ci_files", "ci_symbols", "ci_edges", "ci_import_map", "ci_call_sites", "ci_inheritance_refs",
  "ci_class_ancestors", "ci_ts_imports", "ci_ts_exports", "ci_ts_bindings", "ci_ts_static_props",
].join(", ");

/**
 * Give the planner statistics on the rows this transaction has written: autovacuum sees
 * them only after the commit, and without them the edge rebuild of a large first index
 * writes temporary files until the disk is full. The tables stay locked against another
 * run's ANALYZE until the commit, so large runs of different repos go one after the
 * other. The LOCK takes the same lock as ANALYZE; it is apart to time the wait alone.
 */
async function analyzeIndexTables(repoName: string): Promise<void> {
  const start = performance.now();
  await sql.unsafe(`LOCK TABLE ${INDEX_TABLES} IN SHARE UPDATE EXCLUSIVE MODE`);
  const waited = performance.now() - start;
  if (waited > ANALYZE_WAIT_LOG_MS) {
    console.log(`[yggdrasil] ${repoName} waited ${Math.round(waited)}ms for another large index run to finish`);
  }
  await sql.unsafe(`ANALYZE ${INDEX_TABLES}`);
}

/** Take the repo's lock until the transaction ends. False when another session holds it and `ifLocked` is "skip". */
async function lockRepo(name: string, ifLocked: "wait" | "skip"): Promise<boolean> {
  const key = `yggdrasil:${name}`;
  const [{ locked }] = await sql<{ locked: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(hashtext(${key}::text)) AS locked`;
  if (locked || ifLocked === "skip") return locked;
  console.log(`[yggdrasil] Another session is indexing ${name}: waiting for it to finish...`);
  await sql`SELECT pg_advisory_xact_lock(hashtext(${key}::text))`;
  return true;
}

/**
 * Index a repository, full or incremental based on content hashes. Everything but the
 * embeddings is one transaction under the repo's lock: readers see the old index until
 * it commits, and a run that fails leaves the old index as it was. The embeddings
 * follow the commit, outside the lock; the next run completes missing ones.
 */
export async function indexRepo(config: RepoConfig, options?: IndexOptions & { ifLocked?: "wait" }): Promise<IndexResult>;
export async function indexRepo(config: RepoConfig, options?: IndexOptions): Promise<IndexResult | null>;
export async function indexRepo(config: RepoConfig, options: IndexOptions = {}): Promise<IndexResult | null> {
  const start = performance.now();

  console.log(
    `[yggdrasil] ${options.full ? "Full re-indexing" : "Indexing"} ${config.name} at ${config.path}...`,
  );

  // Before the transaction, so that loading the grammars and the model holds no lock.
  await initParser();
  const requestedLangs = (config.languages ?? ["java", "kotlin", "typescript", "tsx"]) as SupportedLanguage[];
  const langMap: LanguageMap = new Map();
  await Promise.all(requestedLangs.map(async (l) => langMap.set(l, await loadLanguage(l))));

  // Fail fast on an embedding model/dimension misconfig BEFORE doing any indexing work
  // (warmup is memoized, so embedSymbols reuses it). Skipped entirely with --no-embed.
  if (!options.skipEmbeddings) {
    await warmupEmbeddings();
  }

  const written = await inTransaction(async () =>
    (await lockRepo(config.name, options.ifLocked ?? "wait")) ? writeIndex(config, options, requestedLangs, langMap) : null,
  ).catch((e) => {
    throw explainMissingColumn(e);
  });
  if (!written) {
    console.log(`[yggdrasil] Another session is indexing ${config.name}: skipped`);
    return null;
  }

  // ── Phase 3: Embed any symbols that don't have an embedding yet ──
  // Idempotent — also picks up gaps from interrupted prior runs.
  let newEmbeddings = 0;
  let newEmbeddingFailures = 0;
  if (!options.skipEmbeddings) {
    const embed = await embedSymbols(written.repoId);
    newEmbeddings = embed.embedded;
    newEmbeddingFailures = embed.failed;
    if (newEmbeddings > 0 || newEmbeddingFailures > 0) {
      console.log(
        `[yggdrasil] Embedded ${newEmbeddings} symbols (${newEmbeddingFailures} failed) in ${embed.durationMs}ms`,
      );
    }
  }

  const { totalFiles, changedFiles, totalSymbols, totalEdges } = written;
  const durationMs = Math.round(performance.now() - start);

  console.log(
    `[yggdrasil] Indexed ${config.name}: ${changedFiles}/${totalFiles} files changed, ${totalSymbols} symbols, ${totalEdges} edges rebuilt (whole repo), ${durationMs}ms`,
  );

  return {
    repoName: config.name,
    totalFiles,
    changedFiles,
    totalSymbols,
    totalEdges,
    newEmbeddings,
    newEmbeddingFailures,
    durationMs,
  };
}

type LanguageMap = Map<string, Awaited<ReturnType<typeof loadLanguage>>>;

/** The part of an index run that is one transaction. Runs with the repo's lock held. */
async function writeIndex(
  config: RepoConfig,
  options: IndexOptions,
  requestedLangs: SupportedLanguage[],
  langMap: LanguageMap,
): Promise<{ repoId: string } & Pick<IndexResult, "totalFiles" | "changedFiles" | "totalSymbols" | "totalEdges">> {
  // An older binary (a rollback, or a pod beside a newer one) would re-extract the repo
  // with its older rules and stamp the older version: refuse, and leave the index as is.
  const existing = await getRepo(config.name);
  if (typeof existing?.extractor_version === "number" && existing.extractor_version > EXTRACTOR_VERSION) {
    throw new ExtractorVersionAheadError(config.name, existing.extractor_version);
  }

  const repo = await upsertRepo(config.name, config.path);
  await updateRepoGithub(repo.id, await githubBaseFor(config.path));
  // A file's link names HEAD only when its working-tree content is HEAD's; a file
  // that differs from HEAD gets no link.
  // HEAD is read once, before the files: the links and last_commit name the same commit.
  const headCommit = await getHeadCommit(config.path);
  const cleanFiles = headCommit ? await headCleanFiles(config.path, headCommit) : null;
  const linkCommitFor = (path: string) => (cleanFiles?.has(path) ? headCommit : null);

  const versionStale = isExtractorVersionStale(repo.extractor_version);

  if (options.full || versionStale) {
    const [{ count: existingFiles }] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM ci_files WHERE repo_id = ${repo.id}`;
    if (existingFiles > 0) {
      if (versionStale && !options.full) {
        console.log(
          `[yggdrasil] Extractor version ${repo.extractor_version ?? "none"} → ${EXTRACTOR_VERSION}: re-extracting all files`,
        );
      }
      if (options.skipEmbeddings) {
        console.warn(
          `[yggdrasil] WARNING: re-extracting drops every embedding of ${config.name}, and --no-embed skips regenerating them: semantic search stays dead until you run \`bun run embed\`.`,
        );
      }
      const deleteStart = performance.now();
      const deleted = await sql`DELETE FROM ci_files WHERE repo_id = ${repo.id}`;
      console.log(
        `[yggdrasil] Dropped ${deleted.count} existing files (cascades to symbols + edges) in ${Math.round(performance.now() - deleteStart)}ms`,
      );
    }
  }

  const files = await walkRepo(config.path, {
    languages: requestedLangs,
    exclude: config.exclude,
  });

  console.log(`[yggdrasil] Found ${files.length} source files`);

  const currentPaths = files.map((f) => f.relativePath);
  const staleCount = await deleteStaleFiles(repo.id, currentPaths);
  if (staleCount > 0) {
    console.log(`[yggdrasil] Removed ${staleCount} stale files`);
  }

  // ── Phase 1: Extract symbols and imports ──
  let changedFiles = 0;

  // Changed files, whose content_hash is written at the end of the run.
  const pendingHashMarks: { fileId: string; language: string; contentHash: string }[] = [];
  const packages: { fileId: string; packageName: string | null }[] = [];
  const unchangedCleanFileIds: string[] = [];

  for (const file of files) {
    const { id: fileId, changed } = await ensureFile(
      repo.id,
      file.relativePath,
      file.language,
      file.contentHash,
    );

    const linkCommit = linkCommitFor(file.relativePath);
    if (!changed) {
      if (linkCommit) unchangedCleanFileIds.push(fileId);
      continue;
    }
    changedFiles++;
    pendingHashMarks.push({ fileId, language: file.language, contentHash: file.contentHash });

    await clearFileLink(fileId);
    await deleteFileData(fileId);

    const language = langMap.get(file.language)!;
    const source = pgSafeSource(await Bun.file(file.absolutePath).text());
    const tree = parseSource(source, language);
    if (!tree) throw new Error(`Tree-sitter returned no tree for ${file.relativePath}`);

    try {
      const extraction = extractSymbols(source, tree, file.language, language, file.relativePath);
      const qualifiedNames = buildQualifiedNames(extraction);
      packages.push({ fileId, packageName: extraction.packageName });

      // Insert symbols
      const inserts = toSymbolInserts(
        extraction,
        fileId,
        qualifiedNames,
        extraction.symbols.map(() => null),
      );

      let symbolDbIds: string[] = [];
      if (inserts.length > 0) {
        symbolDbIds = await insertSymbolsBatch(inserts);
        // Symbols are inserted with parent_id = NULL (a child needs its parent's DB
        // id, which only exists post-insert). Wire parents up now so the call graph
        // and import top-level filters work — without this every edge fails to resolve.
        await updateSymbolParents(buildParentLinks(extraction.symbols, symbolDbIds));
      }

      // Store raw imports for later resolution
      if (extraction.imports.length > 0) {
        await storeImports(fileId, extraction.imports);
      }
      await storeTsModule(fileId, extraction.tsImports ?? [], extraction.tsExports ?? []);

      // Store call sites + inheritance refs; Phase 2 resolves them repo-wide.
      const callGraph = extractCallGraph(source, tree, file.language, extraction);
      await storeCallGraph(fileId, extraction.symbols, callGraph, symbolDbIds);
      if (linkCommit) await setFileLink(fileId, linkCommit);
    } finally {
      tree.delete();
    }
    if (ANALYZE_AFTER_FILES.has(changedFiles)) await analyzeIndexTables(config.name);
  }
  if (headCommit) await setUnchangedFileLinks(unchangedCleanFileIds, headCommit);

  await options.afterExtract?.();

  // ── Phase 2: Resolve edges (imports, calls, inheritance) ──
  let totalEdges = 0;

  await setFilePackages(packages);
  if (changedFiles >= ANALYZE_BEFORE_EDGES_FROM) await analyzeIndexTables(config.name);

  if (changedFiles > 0 || staleCount > 0) {
    // Delete old import edges and re-resolve
    await deleteImportEdges(repo.id);
    const importEdges = await resolveImports(repo.id);
    totalEdges += importEdges;
    if (importEdges > 0) {
      console.log(`[yggdrasil] Resolved ${importEdges} import edges`);
    }

    // TypeScript (file, local name) → symbol or module, before the call graph reads it.
    const tsStart = performance.now();
    const ts = await rebuildTsBindings(repo.id);
    if (ts.files > 0) {
      const unresolved = Object.entries(ts.unresolved).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(", ");
      console.log(
        `[yggdrasil] Resolved ${ts.imports.length} TypeScript import bindings + ${ts.exports.length} exports (unresolved imports: ${unresolved || "none"}) in ${Math.round(performance.now() - tsStart)}ms`,
      );
    }

    // Rebuild every calls/extends/implements edge in the repo from the stored rows:
    // edges from unchanged files into a changed file cascaded away with its symbols.
    const rebuildStart = performance.now();
    const rebuilt = await rebuildEdges(repo.id);
    totalEdges += rebuilt.inheritanceEdges + rebuilt.overrideEdges + rebuilt.callEdges;
    console.log(
      `[yggdrasil] Rebuilt ${rebuilt.inheritanceEdges} inheritance + ${rebuilt.overrideEdges} overrides + ${rebuilt.callEdges} call edges (whole repo) in ${Math.round(performance.now() - rebuildStart)}ms`,
    );
    if (rebuilt.ts.sites > 0) {
      const counts = (r: Record<string, number>) =>
        Object.entries(r).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
      console.log(
        `[yggdrasil] TypeScript: ${rebuilt.ts.sites} call sites, ${rebuilt.ts.edges.length} call edges (resolved: ${counts(rebuilt.ts.resolved)}; unresolved: ${counts(rebuilt.ts.unresolved)})`,
      );
    }

    if (totalEdges > 0) {
      console.log(`[yggdrasil] Created ${totalEdges} total edges (whole repo)`);
    }
  }

  for (const mark of pendingHashMarks) {
    await markFileIndexed(mark.fileId, mark.language, mark.contentHash);
  }
  // Committed before embedding: embeddings are idempotent, and a failed embed must not
  // force the next run to re-extract (and re-embed) everything again.
  if (versionStale) {
    await updateRepoExtractorVersion(repo.id, EXTRACTOR_VERSION);
  }
  if (headCommit) {
    await updateRepoCommit(repo.id, headCommit);
  }

  return { repoId: repo.id, totalFiles: files.length, changedFiles, totalSymbols: await getRepoSymbolCount(repo.id), totalEdges };
}

/**
 * The walked-relative paths under `repoPath` whose working-tree content is that of
 * commit `head`: tracked files with no staged or unstaged change. An untracked file
 * elsewhere in the tree does not matter. Null when a git command fails.
 * `--no-optional-locks`: the index run never takes `.git/index.lock` in a checkout
 * someone is working in.
 */
async function headCleanFiles(repoPath: string, head: string): Promise<Set<string> | null> {
  const [tracked, changed] = await Promise.all([
    gitPaths(repoPath, ["ls-files", "-z", "--", "."]),
    gitPaths(repoPath, ["diff", "--name-only", "-z", "--relative", "--no-renames", head, "--", "."]),
  ]);
  if (!tracked || !changed) return null;
  const dirty = new Set(changed);
  return new Set(tracked.filter((p) => !dirty.has(p)));
}

/** NUL-separated paths a git command prints in `cwd`, or null when it fails. */
async function gitPaths(cwd: string, args: string[]): Promise<string[] | null> {
  try {
    const proc = Bun.spawn(["git", "--no-optional-locks", ...args], { cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return code === 0 ? out.split("\0").filter((p) => p !== "") : null;
  } catch {
    return null;
  }
}

async function getHeadCommit(repoPath: string): Promise<string | null> {
  try {
    const proc = Bun.spawn(["git", "rev-parse", "HEAD"], {
      cwd: repoPath,
      stdout: "pipe",
      stderr: "ignore",
    });
    const output = await new Response(proc.stdout).text();
    return output.trim() || null;
  } catch {
    return null;
  }
}
