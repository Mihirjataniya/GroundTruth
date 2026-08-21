import type { ImportEdge } from '../types.js';
import type { BlastRadius, BlastTarget } from './types.js';

/** Hops followed outward. Past this the answer is "most of the repository". */
export const DEFAULT_MAX_DEPTH = 4;
/** Files recorded per edited file before the walk gives up and says so. */
const MAX_REACHED = 400;
/** Nearest files named in the output. The rest are counted. */
const MAX_NEAREST = 12;

/**
 * Index of who imports whom, reversed.
 *
 * The import graph runs from importer to imported; a blast radius runs the
 * other way — given a file, who would see it change.
 */
export function reverseGraph(edges: ImportEdge[]): Map<string, string[]> {
  const reverse = new Map<string, string[]>();
  for (const edge of edges) {
    const list = reverse.get(edge.to);
    if (list) list.push(edge.from);
    else reverse.set(edge.to, [edge.from]);
  }
  return reverse;
}

/**
 * Every file that would see a change to `path`, and how far away it is.
 *
 * Breadth-first, so the first time a file is reached is by its shortest route —
 * which is what makes the distance meaningful. The visited set doubles as the
 * cycle guard, and import graphs have cycles routinely.
 *
 * The edited file itself is never in its own radius.
 */
export function blastRadiusOf(
  path: string,
  reverse: Map<string, string[]>,
  maxDepth = DEFAULT_MAX_DEPTH,
): BlastRadius {
  const seen = new Set<string>([path]);
  const nearest: BlastTarget[] = [];
  let direct = 0;
  let total = 0;
  let truncated = false;

  let frontier = [path];
  for (let distance = 1; distance <= maxDepth && frontier.length > 0; distance++) {
    const next: string[] = [];

    for (const node of frontier) {
      for (const importer of reverse.get(node) ?? []) {
        if (seen.has(importer)) continue;
        seen.add(importer);

        if (total >= MAX_REACHED) {
          truncated = true;
          continue;
        }
        total++;
        if (distance === 1) direct++;
        if (nearest.length < MAX_NEAREST) nearest.push({ path: importer, distance });
        next.push(importer);
      }
    }

    frontier = next;
  }

  return { path, direct, total, nearest, truncated };
}

/**
 * Blast radius for every changed file, widest first.
 *
 * Deleted files are included deliberately: something importing a file that no
 * longer exists is the most direct kind of breakage this can point at.
 */
export function computeBlast(
  changedPaths: string[],
  edges: ImportEdge[],
  maxDepth = DEFAULT_MAX_DEPTH,
): BlastRadius[] {
  const reverse = reverseGraph(edges);
  const changed = new Set(changedPaths);

  return changedPaths
    .map((path) => blastRadiusOf(path, reverse, maxDepth))
    .map((radius) => ({
      ...radius,
      // A file already in the change is not somewhere the change might reach
      // unnoticed — the reviewer is looking at it.
      nearest: radius.nearest.filter((t) => !changed.has(t.path)),
    }))
    .sort((a, b) => b.total - a.total || b.direct - a.direct || a.path.localeCompare(b.path));
}

/** Distinct files outside the change that any of it reaches. */
export function reachedOutside(blast: BlastRadius[], changedPaths: string[]): number {
  const changed = new Set(changedPaths);
  const reached = new Set<string>();
  for (const radius of blast) {
    for (const target of radius.nearest) {
      if (!changed.has(target.path)) reached.add(target.path);
    }
  }
  return reached.size;
}
