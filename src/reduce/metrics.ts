import { packForExtension } from '../lang/tsjs.js';
import type { CollectResult } from '../types.js';
import type { FileMetrics, Quadrant } from './types.js';

/**
 * Share of a population at or below a value, from 0 to 1.
 *
 * "At or below" rather than "below" so the largest value reaches 1. Under the
 * stricter definition the maximum can only ever reach (n-1)/n, which on a
 * small repository never clears the high-water mark — a four-file project
 * would report no important files at all.
 *
 * Ties share a rank, which matters because these distributions are full of them.
 */
export function percentileRank(sortedAscending: number[], value: number): number {
  if (sortedAscending.length === 0) return 0;
  let lo = 0;
  let hi = sortedAscending.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedAscending[mid]! <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo / sortedAscending.length;
}

/**
 * Rank a value against the files that have any of the signal at all.
 *
 * Fan-in is heavily zero-inflated: on a typical repository most files are
 * imported by nothing. Ranked against the whole population, a file imported
 * exactly once would sit above ninety per cent of files and be reported as
 * heavily depended upon, which is plainly false.
 *
 * So zero is pinned to zero — a file nothing depends on is not "high fan-in"
 * under any distribution — and everything else is ranked only against the
 * other files that are depended upon at all.
 */
export function rankAmongNonZero(nonZeroSortedAscending: number[], value: number): number {
  if (value <= 0) return 0;
  return percentileRank(nonZeroSortedAscending, value);
}

/**
 * Whether a file scores high on one axis.
 *
 * Two ways to qualify, because a percentile alone answers the wrong question
 * on small populations. Where only a handful of files have any dependents at
 * all, "top quartile" collapses to "be the single maximum", and a file
 * imported by five of nine others gets reported as one nothing depends on —
 * plainly false to anyone who knows the repository.
 *
 * So a file is high if it stands out among its peers, *or* if it is within
 * half of the largest value in the repository. The second clause can only ever
 * admit files numerically close to the top, so it cannot pull in noise.
 */
export function isHighSignal(value: number, pct: number, max: number, threshold: number): boolean {
  if (value <= 0) return false;
  return pct >= threshold || value >= max * 0.5;
}

/**
 * Cross the two axes.
 *
 * Kept as an explicit four-way split rather than a single score so that no
 * amount of one signal can hide the absence of the other. A file with enormous
 * fan-in and no churn must not be ranked as if it were unimportant, and a
 * single blended number always eventually does that.
 */
export function quadrantOf(churnHigh: boolean, fanInHigh: boolean): Quadrant {
  if (churnHigh && fanInHigh) return 'hot-core';
  if (!churnHigh && fanInHigh) return 'bedrock';
  if (churnHigh && !fanInHigh) return 'active-edge';
  return 'periphery';
}

interface Accumulator {
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  authors: Set<string>;
  lastAt: number;
  firstAt: number;
}

/**
 * Per-file metrics for every file tracked at HEAD.
 *
 * Files that appear in history but no longer exist are dropped: they cannot be
 * read, opened or edited, so ranking them would send a reader somewhere that
 * does not exist. How many were dropped is reported by the caller.
 */
export function computeFileMetrics(
  collected: CollectResult,
  highPercentile: number,
): { metrics: FileMetrics[]; historyOnlyPaths: number; degenerateAxes: string[] } {
  const tracked = new Map(collected.files.map((f) => [f.path, f]));

  const acc = new Map<string, Accumulator>();
  let historyOnlyPaths = 0;
  const seenUntracked = new Set<string>();

  for (const commit of collected.commits) {
    for (const change of commit.files) {
      if (!tracked.has(change.path)) {
        if (!seenUntracked.has(change.path)) {
          seenUntracked.add(change.path);
          historyOnlyPaths++;
        }
        continue;
      }
      let entry = acc.get(change.path);
      if (!entry) {
        entry = {
          commits: 0,
          linesAdded: 0,
          linesDeleted: 0,
          authors: new Set(),
          lastAt: commit.at,
          firstAt: commit.at,
        };
        acc.set(change.path, entry);
      }
      entry.commits++;
      entry.linesAdded += change.added ?? 0;
      entry.linesDeleted += change.deleted ?? 0;
      entry.authors.add(commit.authorEmail);
      if (commit.at > entry.lastAt) entry.lastAt = commit.at;
      if (commit.at < entry.firstAt) entry.firstAt = commit.at;
    }
  }

  const fanIn = new Map<string, number>();
  const fanOut = new Map<string, number>();
  for (const edge of collected.imports.edges) {
    fanIn.set(edge.to, (fanIn.get(edge.to) ?? 0) + 1);
    fanOut.set(edge.from, (fanOut.get(edge.from) ?? 0) + 1);
  }

  // Fan-in is only knowable for file types a language pack understands. Ranking
  // a .md file's fan-in against a .ts file's would compare a real measurement
  // against the absence of one.
  const fanInKnown = (ext: string) => packForExtension(ext) !== null;

  const churnValues = collected.files
    .map((f) => acc.get(f.path)?.commits ?? 0)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  const fanInValues = collected.files
    .filter((f) => fanInKnown(f.ext))
    .map((f) => fanIn.get(f.path) ?? 0)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);

  // An axis on which every file scores the same carries no information, and a
  // percentile over it puts everyone at the top. That happens for real — a
  // shallow clone, or a repository whose whole history is one import commit —
  // and the honest response is to withhold the crossing rather than report
  // every file as high-churn with total confidence.
  const degenerateAxes: string[] = [];
  const churnHasSpread = new Set(churnValues).size >= 2;
  const fanInHasSpread = new Set(fanInValues).size >= 2;
  if (!churnHasSpread) degenerateAxes.push('churn');
  if (!fanInHasSpread) degenerateAxes.push('fan-in');
  const crossingPossible = churnHasSpread && fanInHasSpread;
  const maxChurn = churnValues.length ? churnValues[churnValues.length - 1]! : 0;
  const maxFanIn = fanInValues.length ? fanInValues[fanInValues.length - 1]! : 0;

  const metrics: FileMetrics[] = collected.files.map((file) => {
    const a = acc.get(file.path);
    const commits = a?.commits ?? 0;
    const churnPct = rankAmongNonZero(churnValues, commits);

    const known = fanInKnown(file.ext);
    const fanInCount = known ? (fanIn.get(file.path) ?? 0) : null;
    const fanInPct = known ? rankAmongNonZero(fanInValues, fanInCount ?? 0) : null;

    return {
      path: file.path,
      ext: file.ext,
      bytes: file.bytes,
      commits,
      linesAdded: a?.linesAdded ?? 0,
      linesDeleted: a?.linesDeleted ?? 0,
      authors: a?.authors.size ?? 0,
      lastChangedAt: a ? isoDate(a.lastAt) : null,
      firstChangedAt: a ? isoDate(a.firstAt) : null,
      fanIn: fanInCount,
      fanOut: known ? (fanOut.get(file.path) ?? 0) : null,
      churnPct,
      fanInPct,
      quadrant:
        fanInPct === null || !crossingPossible
          ? null
          : quadrantOf(
              isHighSignal(commits, churnPct, maxChurn, highPercentile),
              isHighSignal(fanInCount ?? 0, fanInPct, maxFanIn, highPercentile),
            ),
    };
  });

  return { metrics, historyOnlyPaths, degenerateAxes };
}

/**
 * Choose which files survive into the reduced document.
 *
 * Selection runs per quadrant rather than over one global ordering. A single
 * ranked list is always dominated by whichever axis has the wider spread —
 * usually churn — and bedrock files, which by definition have low churn, drop
 * off the end. Taking a share from each quadrant guarantees the foundation is
 * represented no matter how quiet it is.
 */
export function selectTopFiles(metrics: FileMetrics[], limit: number): FileMetrics[] {
  const ordered = [...metrics].sort(compareSignificance);
  if (ordered.length <= limit) return ordered;

  const quadrants: Array<Quadrant | null> = ['hot-core', 'bedrock', 'active-edge', 'periphery', null];
  const share = Math.max(1, Math.floor(limit / quadrants.length));

  const picked = new Set<string>();
  const out: FileMetrics[] = [];

  for (const q of quadrants) {
    let taken = 0;
    for (const m of ordered) {
      if (taken >= share) break;
      if (m.quadrant !== q || picked.has(m.path)) continue;
      picked.add(m.path);
      out.push(m);
      taken++;
    }
  }

  // Any budget left over goes to the most significant files regardless of quadrant.
  for (const m of ordered) {
    if (out.length >= limit) break;
    if (picked.has(m.path)) continue;
    picked.add(m.path);
    out.push(m);
  }

  return out.sort(compareSignificance);
}

/**
 * Order within a quadrant. Both axes contribute equally; ties break on raw
 * fan-in, then path, so output is byte-identical across runs.
 */
function compareSignificance(a: FileMetrics, b: FileMetrics): number {
  const scoreA = a.churnPct + (a.fanInPct ?? 0);
  const scoreB = b.churnPct + (b.fanInPct ?? 0);
  if (scoreB !== scoreA) return scoreB - scoreA;
  const fanA = a.fanIn ?? 0;
  const fanB = b.fanIn ?? 0;
  if (fanB !== fanA) return fanB - fanA;
  return a.path.localeCompare(b.path);
}

function isoDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}
