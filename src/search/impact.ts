import { inSnapshot } from "../db/connection.ts";
import { getSymbolById } from "../db/symbols.ts";
import { getImpact as getImpactEdges, type EdgeResolution } from "../db/edges.ts";
import { timed, type ImpactTracer } from "../tracing/trace.ts";
import { mergeBest } from "./affected.ts";
import { classifyArchetype, filterByArchetypeExclude, type Archetype } from "./archetype.ts";
import { lookupSymbols, overloadOf, type Overload, type SymbolCandidates, type Target } from "./lookup.ts";

export interface ImpactResult {
  symbol: {
    name: string;
    qualified_name: string;
    kind: string;
    file_path: string;
    repo_name: string;
    archetype: Archetype;
  };
  affected: ImpactEntry[];
  archetype_counts: Partial<Record<Archetype, number>>;
}

/** The answer for a name several symbols share. The counts are taken before `archetypeExclude`. */
export interface JoinedImpactResult {
  /** The first of `overloads`. */
  symbol: ImpactResult["symbol"];
  /** Each symbol with the size of its own blast radius, the other overloads left out. */
  overloads: Array<Overload & { affected: number }>;
  affected_total: number;
  archetype_counts: ImpactResult["archetype_counts"];
  /** Never an overload itself. `overloads`: the `n` of each overload whose blast radius holds the entry. */
  affected: Array<ImpactEntry & { overloads: number[] }>;
}

export interface ImpactEntry {
  id: string;
  name: string;
  qualified_name: string;
  kind: string;
  file_path: string;
  repo_name: string;
  depth: number;
  edge_kind: string;
  /** How the edge that reached this entry was resolved; null for extends/implements/imports. */
  resolution: EdgeResolution | null;
  /**
   * The ancestor method this entry's call went through: it calls `via`, which the
   * changed method (or a symbol on its path) overrides. Null for a direct edge.
   */
  via: string | null;
  via_id: string | null;
  confidence: number;
  archetype: Archetype;
}

/**
 * Confidence scoring by depth. Structural edges (extends/implements/overrides) get a
 * boost; a dispatched caller (via set) scores like a direct one.
 * Depth 0 = the changed symbol itself (never present in the blast radius — the
 * traversal seeds direct callers at depth 1, see getImpact). So in practice the
 * lowest depth seen here is 1 (direct callers → 0.7); the depth-0 → 1.0 entry stays
 * to document that the symbol itself would score 1.0.
 */
export function confidenceScore(depth: number, edgeKind: string): number {
  const baseScore: Record<number, number> = { 0: 1.0, 1: 0.7, 2: 0.4, 3: 0.2 };
  const base = baseScore[depth] ?? 0.1;
  const structuralBoost =
    edgeKind === "extends" || edgeKind === "implements" || edgeKind === "overrides" ? 0.2 : 0;
  return Math.min(1.0, base + structuralBoost);
}

const CONFIDENCE_BUCKETS: Array<{ min: number; max: number }> = [
  { min: 0.8, max: 1.0 },
  { min: 0.6, max: 0.8 },
  { min: 0.4, max: 0.6 },
  { min: 0.2, max: 0.4 },
  { min: 0.0, max: 0.2 },
];

interface ImpactCoreOptions {
  tracer?: ImpactTracer;
  archetypeExclude?: Archetype[];
}

/**
 * Analyze the blast radius of the symbols `name` means (see lookupSymbols): one symbol, the
 * joined answer when several share the qualified name, or candidates. Null when nothing
 * matches; throws NoSymbolAtLineError when `line` is given and none of them starts there.
 */
export async function analyzeImpact(
  name: string,
  options?: { repo?: string; line?: number; maxDepth?: number; tracer?: ImpactTracer; archetypeExclude?: Archetype[] },
): Promise<ImpactResult | JoinedImpactResult | SymbolCandidates | null> {
  const { repo, line, maxDepth = 3, tracer, archetypeExclude } = options ?? {};
  tracer?.setQuery(name, maxDepth, repo);

  return inSnapshot(async () => {
    const found = await timed(tracer, "lookup", lookupSymbols(name, { repo, line }));
    if (!found || "candidates" in found) return found;
    const { matches } = found;
    return matches.length === 1
      ? impactForTarget(matches[0], maxDepth, { tracer, archetypeExclude })
      : impactForOverloads(matches, maxDepth, { tracer, archetypeExclude });
  });
}

/** Analyze blast radius for an already-resolved symbol id. Avoids the lossy
 *  re-resolution by qualified_name (overloads / multi-repo collisions) for callers
 *  that already hold a concrete id, so target, edges, and blast radius all describe
 *  the same symbol. */
export async function analyzeImpactBySymbolId(
  symbolId: string,
  options?: { maxDepth?: number; tracer?: ImpactTracer; archetypeExclude?: Archetype[] },
): Promise<ImpactResult | null> {
  const maxDepth = options?.maxDepth ?? 3;
  const tracer = options?.tracer;

  return inSnapshot(async () => {
    const target = await timed(tracer, "lookup", getSymbolById(symbolId));
    if (!target) return null;
    tracer?.setQuery(target.qualified_name, maxDepth);

    return impactForTarget(target, maxDepth, {
      tracer,
      archetypeExclude: options?.archetypeExclude,
    });
  });
}

/** Most certain first; ties by depth, qualified name, file and id, so equal indexes give equal lists. */
function compareImpact(a: ImpactEntry, b: ImpactEntry): number {
  const text = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  return (
    b.confidence - a.confidence ||
    a.depth - b.depth ||
    text(a.qualified_name, b.qualified_name) ||
    text(a.file_path, b.file_path) ||
    text(a.id, b.id)
  );
}

const symbolOf = (target: Target): ImpactResult["symbol"] => ({
  name: target.name,
  qualified_name: target.qualified_name,
  kind: target.kind,
  file_path: target.file_path,
  repo_name: target.repo_name,
  archetype: classifyArchetype(target),
});

/** Traverse incoming edges from a symbol; score by depth and tag archetypes. In no useful order. */
async function blastRadius(symbolId: string, maxDepth: number): Promise<ImpactEntry[]> {
  return (await getImpactEdges(symbolId, maxDepth)).map((r) => ({
    id: r.id,
    name: r.name,
    qualified_name: r.qualified_name,
    kind: r.kind,
    file_path: r.file_path,
    repo_name: r.repo_name,
    depth: r.depth,
    edge_kind: r.edge_kind,
    resolution: r.resolution,
    via: r.via,
    via_id: r.via_id,
    confidence: confidenceScore(r.depth, r.edge_kind),
    archetype: classifyArchetype(r),
  }));
}

/** Count, filter and sort an answer's entries, and record them on the trace. */
function finish<E extends ImpactEntry>(
  all: E[],
  { tracer, archetypeExclude }: ImpactCoreOptions,
): { affected: E[]; archetype_counts: ImpactResult["archetype_counts"] } {
  const tScoringStart = performance.now();
  // Compute archetype distribution over the pre-filter set so callers can see what
  // got excluded (vital for "why did my filter return 0 hits?" diagnostics).
  const archetype_counts: Partial<Record<Archetype, number>> = {};
  for (const e of all) archetype_counts[e.archetype] = (archetype_counts[e.archetype] ?? 0) + 1;

  const affected = filterByArchetypeExclude(all, archetypeExclude);
  affected.sort(compareImpact);
  tracer?.recordTiming("scoring", performance.now() - tScoringStart);

  if (tracer) {
    const hopCounts = new Map<number, number>();
    for (const e of all) hopCounts.set(e.depth, (hopCounts.get(e.depth) ?? 0) + 1);
    [...hopCounts.entries()]
      .sort((a, b) => a[0] - b[0])
      .forEach(([depth, count]) => tracer.recordHop(depth, count));
    for (const bucket of CONFIDENCE_BUCKETS) {
      const count = affected.filter((a) => {
        // Top bucket [0.8, 1.0] is closed on the right; others half-open [min, max).
        return bucket.max === 1.0
          ? a.confidence >= bucket.min && a.confidence <= bucket.max
          : a.confidence >= bucket.min && a.confidence < bucket.max;
      }).length;
      tracer.recordConfidenceBucket(bucket.min, bucket.max, count);
    }
    tracer.setFinal(
      affected.length,
      affected.map((a) => ({
        symbolId: a.id,
        qualifiedName: a.qualified_name,
        kind: a.kind,
        depth: a.depth,
        edgeKind: a.edge_kind,
        resolution: a.resolution,
        via: a.via,
        confidence: a.confidence,
      })),
    );
  }
  return { affected, archetype_counts };
}

async function impactForTarget(target: Target, maxDepth: number, options: ImpactCoreOptions): Promise<ImpactResult> {
  const { tracer } = options;
  tracer?.setStart(target.id, target.qualified_name, target.kind);
  const all = await timed(tracer, "traversal", blastRadius(target.id, maxDepth));
  const { affected, archetype_counts } = finish(all, options);
  return { symbol: symbolOf(target), affected, archetype_counts };
}

/** One traversal per overload, joined to one entry per affected symbol. The trace starts at the first overload. */
async function impactForOverloads(targets: Target[], maxDepth: number, options: ImpactCoreOptions): Promise<JoinedImpactResult> {
  const { tracer } = options;
  tracer?.setStart(targets[0].id, targets[0].qualified_name, targets[0].kind);

  const own = new Set(targets.map((t) => t.id));
  const radii = await timed(tracer, "traversal", (async () => {
    const out: ImpactEntry[][] = [];
    for (const t of targets) out.push((await blastRadius(t.id, maxDepth)).filter((e) => !own.has(e.id)));
    return out;
  })());

  const all = mergeBest(radii.map((affected, i) => ({ source: i + 1, affected })))
    .map(({ entry, sources }) => ({ ...entry, overloads: sources }));
  const { affected, archetype_counts } = finish(all, options);
  return {
    symbol: symbolOf(targets[0]),
    overloads: targets.map((t, i) => ({ ...overloadOf(t, i), affected: radii[i].length })),
    affected_total: all.length,
    archetype_counts,
    affected,
  };
}
