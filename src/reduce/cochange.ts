import type { CommitFact, Gap } from '../types.js';
import type { CoChangeCluster } from './types.js';

/** Distinct pairs held before the accumulator gives up and says so. */
const MAX_PAIRS = 2_000_000;
/** A cluster past this size is a directory, not a feature. */
const MAX_CLUSTER_SIZE = 12;

export interface CoChangeOptions {
  largeCommitThreshold: number;
  minSupport: number;
  minScore: number;
  /** Only these files are considered — normally the ones tracked at HEAD. */
  eligible: Set<string>;
}

/**
 * Find files that repeatedly change in the same commit.
 *
 * This is the signal no static analysis can produce: it reveals feature
 * boundaries that cut across the directory tree, and coupling between files
 * that never import each other.
 */
export function computeCoChange(
  commits: CommitFact[],
  opts: CoChangeOptions,
): { clusters: CoChangeCluster[]; gaps: Gap[] } {
  const gaps: Gap[] = [];
  const support = new Map<string, number>();
  const pairSupport = new Map<string, number>();
  let skippedLarge = 0;
  let pairsCapped = false;

  for (const commit of commits) {
    const files = [...new Set(commit.files.map((f) => f.path))]
      .filter((p) => opts.eligible.has(p))
      .sort();

    // A commit touching hundreds of files is a rename, a format sweep or a
    // generated-code refresh. Pairing everything in it would drown the real
    // signal in combinations that mean nothing.
    if (files.length > opts.largeCommitThreshold) {
      skippedLarge++;
      continue;
    }

    for (const f of files) support.set(f, (support.get(f) ?? 0) + 1);

    if (pairsCapped) continue;
    for (let i = 0; i < files.length; i++) {
      for (let j = i + 1; j < files.length; j++) {
        const key = `${files[i]}\0${files[j]}`;
        const next = (pairSupport.get(key) ?? 0) + 1;
        if (next === 1 && pairSupport.size >= MAX_PAIRS) {
          pairsCapped = true;
          break;
        }
        pairSupport.set(key, next);
      }
      if (pairsCapped) break;
    }
  }

  if (skippedLarge > 0) {
    gaps.push({
      kind: 'cochange-large-commits-skipped',
      detail: `Commits touching more than ${opts.largeCommitThreshold} files were excluded from co-change, since they pair every file with every other. Coupling that only ever appeared in such commits is not reported.`,
      count: skippedLarge,
    });
  }
  if (pairsCapped) {
    gaps.push({
      kind: 'cochange-pairs-capped',
      detail: `Stopped accumulating new file pairs at ${MAX_PAIRS}. Co-change is computed from the pairs seen before that point.`,
      count: MAX_PAIRS,
    });
  }

  // Overlap rather than raw count: a raw count simply re-lists whichever files
  // change most, which the churn ranking already covers. Overlap asks how much
  // of each file's history the other accounts for.
  const edges: Array<{ a: string; b: string; score: number; support: number }> = [];
  for (const [key, together] of pairSupport) {
    if (together < opts.minSupport) continue;
    const sep = key.indexOf('\0');
    const a = key.slice(0, sep);
    const b = key.slice(sep + 1);
    const union = (support.get(a) ?? 0) + (support.get(b) ?? 0) - together;
    if (union <= 0) continue;
    const score = together / union;
    if (score < opts.minScore) continue;
    edges.push({ a, b, score, support: together });
  }

  edges.sort((x, y) => y.score - x.score || y.support - x.support || x.a.localeCompare(y.a));

  const clusters = buildClusters(edges);
  const withCounts = countClusterCommits(clusters, commits, opts);

  return { clusters: withCounts, gaps };
}

/**
 * Group connected pairs into clusters.
 *
 * Union-find over the surviving edges, strongest first, with a size cap: past
 * a dozen files a "cluster" has stopped describing a feature and started
 * describing a directory, which the file tree already shows.
 */
function buildClusters(
  edges: Array<{ a: string; b: string; score: number; support: number }>,
): Array<{ files: string[]; strength: number }> {
  const parent = new Map<string, string>();
  const size = new Map<string, number>();
  const strength = new Map<string, number>();

  const find = (x: string): string => {
    let root = parent.get(x) ?? x;
    while (root !== (parent.get(root) ?? root)) root = parent.get(root)!;
    let cur = x;
    while (cur !== root) {
      const next = parent.get(cur) ?? cur;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };

  for (const edge of edges) {
    const ra = find(edge.a);
    const rb = find(edge.b);
    if (ra === rb) continue;
    const merged = (size.get(ra) ?? 1) + (size.get(rb) ?? 1);
    if (merged > MAX_CLUSTER_SIZE) continue;
    parent.set(rb, ra);
    size.set(ra, merged);
    strength.set(ra, Math.max(strength.get(ra) ?? 0, strength.get(rb) ?? 0, edge.score));
  }

  const groups = new Map<string, string[]>();
  for (const edge of edges) {
    for (const node of [edge.a, edge.b]) {
      const root = find(node);
      const list = groups.get(root) ?? [];
      if (!list.includes(node)) list.push(node);
      groups.set(root, list);
    }
  }

  return [...groups.entries()]
    .filter(([, files]) => files.length >= 2)
    .map(([root, files]) => ({ files: files.sort(), strength: strength.get(root) ?? 0 }))
    .sort((a, b) => b.strength - a.strength || b.files.length - a.files.length);
}

/** How many commits actually moved two or more members of each cluster together. */
function countClusterCommits(
  clusters: Array<{ files: string[]; strength: number }>,
  commits: CommitFact[],
  opts: CoChangeOptions,
): CoChangeCluster[] {
  const membership = new Map<string, number[]>();
  clusters.forEach((cluster, index) => {
    for (const file of cluster.files) {
      const list = membership.get(file) ?? [];
      list.push(index);
      membership.set(file, list);
    }
  });

  const counts = new Array(clusters.length).fill(0);
  for (const commit of commits) {
    const files = [...new Set(commit.files.map((f) => f.path))];
    if (files.length > opts.largeCommitThreshold) continue;
    const hits = new Map<number, number>();
    for (const file of files) {
      for (const index of membership.get(file) ?? []) {
        hits.set(index, (hits.get(index) ?? 0) + 1);
      }
    }
    for (const [index, n] of hits) if (n >= 2) counts[index]++;
  }

  return clusters.map((c, i) => ({
    files: c.files,
    strength: Number(c.strength.toFixed(3)),
    commits: counts[i] as number,
  }));
}
