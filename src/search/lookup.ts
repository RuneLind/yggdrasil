/** From a name to the symbols it means, for `impact` and `symbol_context`. */
import { findSymbolByQualifiedName, findSymbolsByShortName, type CiSymbol } from "../db/symbols.ts";
import { CONTAINER_KINDS } from "../indexer/symbol-extractor.ts";
import { attachLinks } from "./links.ts";

export type Target = CiSymbol & { file_path: string; repo_name: string };

/** The answer to a name that means several symbols, or none for certain: one candidate per repo and qualified name. */
export interface SymbolCandidates {
  candidates: Array<{
    qualified_name: string;
    kind: string;
    /** `<repo>/<path>`; this and the fields around it are the group's first symbol's. */
    file: string;
    lines: string;
    commit?: string;
    github_url?: string;
    /** How many symbols share the qualified name in that repo. */
    overloads: number;
  }>;
  /** All candidates, before the limit. */
  total: number;
  /** How to choose one. */
  note: string;
}

/** One of the symbols that share a qualified name, as the joined answers list them. */
export interface Overload {
  /** Its number in this answer, from 1, by file and line. */
  n: number;
  kind: string;
  /** `<repo>/<path>` */
  file: string;
  line: number;
  signature: string | null;
}

export const overloadOf = (t: Target, i: number): Overload => ({
  n: i + 1,
  kind: t.kind,
  file: `${t.repo_name}/${t.file_path}`,
  line: t.start_line,
  signature: t.signature,
});

/** `line` was given, and none of the name's symbols starts there. The message lists the lines they start on. */
export class NoSymbolAtLineError extends Error {}

const MAX_CANDIDATES = 10;
const WITH_REPO = "repo (the first part of a candidate's `file`)";
const SEVERAL_NAMES_NOTE = "several symbols match; call again with one qualified_name";
const SEVERAL_REPOS_NOTE = `the same qualified_name is in several repos; call again with that qualified_name and ${WITH_REPO}`;
const NAMES_AND_REPOS_NOTE = `several symbols match; call again with one qualified_name, and with ${WITH_REPO} for one that is in several repos`;

/** `names`: the number of qualified names; `groups`: of candidates, more than `names` when a name is in several repos. */
function noteFor(names: number, groups: number, lastPartOnly: boolean): string {
  if (lastPartOnly) {
    const found = names === 1 ? "one has its last part as its name" : `${names} have its last part as their name`;
    const repo = names === groups ? "" : names === 1 ? ` and ${WITH_REPO}` : `, and with ${WITH_REPO} for one that is in several repos`;
    // Not "only the last part matches": in `wrong.pkg.Svc.get`, `Svc.get` may match too, and was not tried.
    const shorter = names === 1 ? "" : ", or with fewer parts in front of the name";
    return `no qualified name ends with the whole query, but ${found}; call again with a candidate's qualified_name${repo}${shorter}`;
  }
  return names === groups ? SEVERAL_NAMES_NOTE : names === 1 ? SEVERAL_REPOS_NOTE : NAMES_AND_REPOS_NOTE;
}

/** Without each constructor whose class is also a match: `p.Svc` and its constructors `p.Svc.Svc` all end with `Svc`. */
function withoutOwnConstructors(matches: Target[]): Target[] {
  const containers = new Set(matches.filter((m) => CONTAINER_KINDS.has(m.kind)).map((m) => m.id));
  return matches.filter((m) => !(m.kind === "constructor" && m.parent_id !== null && containers.has(m.parent_id)));
}

/** By repo and qualified name, in the order of each group's first symbol. */
function groupByName(matches: Target[]): Target[][] {
  const groups = new Map<string, Target[]>();
  for (const m of matches) {
    const key = JSON.stringify([m.repo_name, m.qualified_name]);
    const group = groups.get(key);
    if (group) group.push(m);
    else groups.set(key, [m]);
  }
  return [...groups.values()];
}

async function candidatesOf(groups: Target[][], lastPartOnly: boolean): Promise<SymbolCandidates> {
  const shown = groups.slice(0, MAX_CANDIDATES);
  const linked = await attachLinks(shown.map((g) => g[0]));
  const names = new Set(groups.map((g) => g[0].qualified_name)).size;
  return {
    candidates: linked.map((c, i) => ({
      qualified_name: c.qualified_name,
      kind: c.kind,
      file: `${c.repo_name}/${c.file_path}`,
      lines: `${c.start_line}-${c.end_line}`,
      ...(c.github_url ? { commit: c.commit, github_url: c.github_url } : {}),
      overloads: shown[i].length,
    })),
    total: groups.length,
    note: noteFor(names, groups.length, lastPartOnly),
  };
}

/**
 * The symbols `query` means: those with exactly that qualified name, else those of the
 * short-name fallback (findSymbolsByShortName). Symbols that share repo and qualified name
 * are one answer, returned as `matches` in file and line order. Several such groups give
 * candidates, so a name never silently picks one; so does a query with a `.` that matches by
 * its last segment only: `WrongClass.getData` must not answer for another class.
 *
 * `line` keeps the matches that start on it, and throws NoSymbolAtLineError when none does.
 * Null when nothing matches. Call it inside the snapshot the rest of the answer is read from.
 */
export async function lookupSymbols(
  query: string,
  options: { repo?: string; line?: number } = {},
): Promise<{ matches: Target[] } | SymbolCandidates | null> {
  const { repo, line } = options;
  const exact = await findSymbolByQualifiedName(query, repo);
  const short = exact.length > 0 ? null : await findSymbolsByShortName(query, repo);
  const groups = groupByName(withoutOwnConstructors(short?.symbols ?? exact));
  if (groups.length === 0) return null;
  const lastPartOnly = short?.matchedBy === "name" && query.includes(".");
  if (groups.length > 1 || lastPartOnly) return candidatesOf(groups, lastPartOnly);

  const [group] = groups;
  if (line === undefined) return { matches: group };
  const matches = group.filter((m) => m.start_line === line);
  if (matches.length === 0) {
    const lines = new Map<string, Set<number>>();
    for (const m of group) lines.set(m.file_path, (lines.get(m.file_path) ?? new Set()).add(m.start_line));
    const starts = [...lines].map(([path, at]) => `${path}: ${[...at].join(", ")}`).join("; ");
    throw new NoSymbolAtLineError(`${group[0].qualified_name} does not start on line ${line}. It starts on these lines: ${starts}`);
  }
  return { matches };
}
