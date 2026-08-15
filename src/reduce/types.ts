import type { EntryPointFact, Gap } from '../types.js';

export const REDUCE_SCHEMA_VERSION = 1;

/**
 * Where a file sits once churn and fan-in are crossed.
 *
 * The crossing is the point of the tool, and it is deliberately not a product
 * of the two numbers: multiplying would drive any file with low churn to zero,
 * which is exactly backwards for the most important category. A file untouched
 * for three years and imported by forty modules is load-bearing foundation —
 * the shared helpers and types a newcomer would otherwise reinvent badly. Low
 * churn is never evidence that something is dead.
 */
export type Quadrant =
  /** Changes often, many files depend on it. Every edit here is high-blast-radius. */
  | 'hot-core'
  /** Rarely changes, many files depend on it. The foundation; read before touching. */
  | 'bedrock'
  /** Changes often, little depends on it. Where features are actively being built. */
  | 'active-edge'
  /** Neither. The outer edge of the project. */
  | 'periphery';

export interface FileMetrics {
  path: string;
  ext: string;
  bytes: number | null;
  /** Commits that touched this file, after renames were folded forward. */
  commits: number;
  linesAdded: number;
  linesDeleted: number;
  /** Distinct author addresses. Counted only — no names or addresses are carried through. */
  authors: number;
  lastChangedAt: string | null;
  firstChangedAt: string | null;
  /** Files importing this one. null when no language pack claims this file type. */
  fanIn: number | null;
  /** Files this one imports. null for the same reason. */
  fanOut: number | null;
  /** Rank of `commits` among tracked files, 0 to 1. */
  churnPct: number;
  /** Rank of `fanIn` among files where fan-in is knowable, 0 to 1. */
  fanInPct: number | null;
  /** null when fan-in is unknown, because the crossing needs both axes. */
  quadrant: Quadrant | null;
}

export interface CoChangeCluster {
  files: string[];
  /** Strongest pair score inside the cluster, 0 to 1. */
  strength: number;
  /** Commits in which two or more members changed together. */
  commits: number;
}

export interface CommandFact {
  /** 'build', 'test', 'lint', 'start', 'dev', or 'ci'. */
  kind: string;
  command: string;
  /** Where this came from, e.g. 'package.json scripts.test'. Nothing here is inferred. */
  evidence: string;
}

export interface LanguageSummary {
  ext: string;
  files: number;
  bytes: number;
}

export interface ReducedRepo {
  schemaVersion: number;
  /** Identifies exactly what this describes, so staleness is detectable. */
  stamp: {
    head: string;
    branch: string | null;
    dirty: boolean;
    generatedAt: string;
    toolVersion: string;
  };
  overview: {
    name: string | null;
    version: string | null;
    trackedFiles: number;
    commitsAnalysed: number;
    firstCommitAt: string | null;
    lastCommitAt: string | null;
    languages: LanguageSummary[];
    quadrantCounts: Record<Quadrant, number>;
  };
  commands: CommandFact[];
  entryPoints: EntryPointFact[];
  /** Ranked files, most significant first. Truncated to a budget; truncation is recorded in gaps. */
  files: FileMetrics[];
  coChange: CoChangeCluster[];
  externals: Array<{ name: string; importedBy: number; declared: boolean; builtin: boolean }>;
  /** Everything the run could not determine, carried forward from collection plus anything reduction lost. */
  gaps: Gap[];
}

export interface ReduceOptions {
  /** Files carried into the reduced document. The rest are counted, not listed. */
  topFiles?: number;
  /**
   * Percentile at or above which an axis counts as "high".
   *
   * Quartile rather than median: fan-in is heavily zero-inflated — most files
   * are imported by nothing — so a median split would call an unremarkable
   * file "high fan-in".
   */
  highPercentile?: number;
  /**
   * Commits touching more files than this are excluded from co-change.
   *
   * Mass renames, lockfile bumps and format sweeps pair every file with every
   * other file. On a real repository these commits produced 36% of all pairs
   * while carrying almost no information about which files belong together.
   */
  largeCommitThreshold?: number;
  /** Minimum times two files must change together before the pair is trusted. */
  minCoChangeSupport?: number;
  /** Minimum overlap score for a pair to become a cluster edge. */
  minCoChangeScore?: number;
}
