/** Comparing and merging the entries of several blast radii, for detect_changes and for impact on overloads. */
import type { ImpactEntry } from "./impact.ts";

export interface AffectedSymbol extends ImpactEntry {
  /** Every changed symbol whose blast radius reaches this entry (qualified names, one per symbol id). */
  changed_symbols: string[];
}

type Ranked = {
  edge_kind: string;
  confidence: number;
  depth: number;
  resolution?: string | null;
  via?: string | null;
  via_id?: string | null;
  qualified_name?: string;
  id?: string;
};

const EDGE_ORDER = ["calls", "overrides", "extends", "implements"];
/** The surest first: `super` is a call on `super`, `chain` one on what another call or a property gives. */
const RESOLUTION_ORDER = ["local", "static", "super", "typed", "chain"];

/** Position in `order`; an unknown value after every known one; null or missing last of all. */
function orderOf(order: string[], value: string | null | undefined): number {
  if (value === null || value === undefined) return order.length + 1;
  const i = order.indexOf(value);
  return i >= 0 ? i : order.length;
}

/** Compare two optional strings: present before missing, then by code unit. */
function compareText(a: string | null | undefined, b: string | null | undefined): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  return a < b ? -1 : 1;
}

/**
 * A total order on affected entries, so a merge keeps the same entry whatever the input
 * order: any edge kind above imports; then confidence; edge kind (calls, overrides, extends,
 * implements, others by name); depth; resolution; a direct edge before one `via` an
 * ancestor, then `via`; qualified name; id.
 */
export function compareAffected(a: Ranked, b: Ranked): number {
  const rank = (e: Ranked) => (e.edge_kind === "imports" ? 1 : 0);
  return (
    rank(a) - rank(b) ||
    b.confidence - a.confidence ||
    orderOf(EDGE_ORDER, a.edge_kind) - orderOf(EDGE_ORDER, b.edge_kind) ||
    compareText(a.edge_kind, b.edge_kind) ||
    a.depth - b.depth ||
    orderOf(RESOLUTION_ORDER, a.resolution) - orderOf(RESOLUTION_ORDER, b.resolution) ||
    compareText(a.resolution, b.resolution) ||
    Number(Boolean(a.via)) - Number(Boolean(b.via)) ||
    compareText(a.via, b.via) ||
    compareText(a.via_id, b.via_id) ||
    compareText(a.qualified_name, b.qualified_name) ||
    compareText(a.id, b.id)
  );
}

/**
 * One entry per symbol id across the lists: the best one by compareAffected (so a call wins
 * over an import even at lower confidence), with the source of each list that holds the id.
 * In the order the ids first appear.
 */
export function mergeBest<S>(lists: Array<{ source: S; affected: ImpactEntry[] }>): Array<{ entry: ImpactEntry; sources: S[] }> {
  const merged = new Map<string, { entry: ImpactEntry; sources: Set<S> }>();
  for (const { source, affected } of lists) {
    for (const entry of affected) {
      const m = merged.get(entry.id);
      if (!m) merged.set(entry.id, { entry, sources: new Set([source]) });
      else {
        if (compareAffected(entry, m.entry) < 0) m.entry = entry;
        m.sources.add(source);
      }
    }
  }
  return [...merged.values()].map((m) => ({ entry: m.entry, sources: [...m.sources] }));
}

/**
 * detect_changes' list: mergeBest over the changed symbols' blast radii, each entry naming
 * every changed symbol that reached it. Sorted by compareAffected.
 */
export function mergeAffected(
  perChanged: Array<{ changed: { id: string; qualified_name: string }; affected: ImpactEntry[] }>,
): AffectedSymbol[] {
  const names = new Map(perChanged.map(({ changed }) => [changed.id, changed.qualified_name]));
  return mergeBest(perChanged.map(({ changed, affected }) => ({ source: changed.id, affected })))
    .map(({ entry, sources }) => ({ ...entry, changed_symbols: sources.map((id) => names.get(id)!) }))
    .sort(compareAffected);
}
