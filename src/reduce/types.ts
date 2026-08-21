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
/**
 * These names describe *reach*, never importance or risk.
 *
 * Fan-in counts imports. It cannot tell an icon component imported by twenty
 * files from an auth store imported by twenty files: one breaks loudly at
 * compile time and looks wrong, the other breaks quietly in production and
 * loses someone's session. Separating those needs knowledge of what the code
 * does, which is exactly the kind of thing this tool must not invent — so the
 * output reports how far a change travels and leaves severity to the reader.
 */
export type Quadrant =
  /** Changes often and is widely imported. A change to it reaches many files. */
  | 'hot-core'
  /** Rarely changes, widely imported. Settled shared code. */
  | 'bedrock'
  /** Changes often, little imports it. Where features are actively being built. */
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

/**
 * A directory, with its own files rolled into one unit.
 *
 * Membership is the files sitting *directly* in the directory, never its
 * subdirectories: `app/api` and `app/api/v2` are two modules with a real
 * dependency between them, and merging them would hide exactly the edge worth
 * seeing. No depth is chosen and no directory is judged to be "the real"
 * boundary — every directory holding files is reported, and ranking decides
 * which are worth showing.
 */
export interface ModuleFact {
  /** Repo-relative directory. '' is the repository root. */
  path: string;
  /** Files directly in this directory. */
  files: number;
  /** Of those, the ones a language pack claims, so import edges are knowable. */
  sourceFiles: number;
  /**
   * Distinct commits touching any member — not the sum of its files' commits.
   * One commit changing three files in the same module is one commit to it.
   */
  commits: number;
  /** Distinct author addresses across the module. Counted only; no addresses are carried. */
  authors: number;
  lastChangedAt: string | null;
  /** Modules importing this one. The rolled-up equivalent of fan-in. */
  importedBy: number;
  /** Modules this one imports. */
  imports: number;
  /** Most significant members, in the same order the file ranking uses. */
  topFiles: string[];
}

/**
 * One module importing another.
 *
 * Edges inside a module are dropped: they say nothing about how the pieces fit
 * together, and on any real repository they outnumber the ones that do.
 */
export interface ModuleEdge {
  from: string;
  to: string;
  /** Distinct files in `from` that import something in `to`. */
  files: number;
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
  /** May span several lines: a CI `run:` block is one script, not a list. */
  command: string;
  /** Repo-relative directory the command runs in. '' means the repository root. */
  directory: string;
  /** Where this came from, e.g. 'server/package.json scripts.test'. Nothing here is inferred. */
  evidence: string;
}

export interface PackageSummary {
  /** Repo-relative path to the manifest. */
  path: string;
  name: string | null;
  version: string | null;
}

/**
 * A documentation file, with the one thing that decides whether to trust it.
 *
 * Documentation is increasingly what people actually read instead of code, so
 * it is high-value input for an agent — but it rots silently, and a confident
 * README describing an architecture that moved on is worse than none. The
 * commit gap between a doc's last edit and the code's is measurable, so it is
 * measured rather than left to the reader to wonder about.
 */
export interface DocFact {
  path: string;
  bytes: number | null;
  /**
   * Whether git knows about it. Untracked documentation is common and often
   * the most useful thing present — one repository's entire operations manual
   * was a gitignored file.
   */
  tracked: boolean;
  lastChangedAt: string | null;
  /**
   * Commits that touched anything since this document was last edited.
   * null for untracked files, which have no history — reporting zero would
   * claim they are current, which nothing supports.
   */
  commitsSince: number | null;
  /** Sits at the repository root or a package root, rather than buried. */
  topLevel: boolean;
  /** Matches a conventional documentation name (README, ARCHITECTURE, DEPLOYMENT, …). */
  conventional: boolean;
}

export interface LanguageSummary {
  ext: string;
  files: number;
  bytes: number;
}

export interface ReducedRepo {
  schemaVersion: number;
  /**
   * Identifies exactly what this describes, so staleness is detectable.
   *
   * Deliberately carries no wall-clock time. Every field here is a property of
   * the repository, which makes the whole document reproducible: the same
   * commit always produces byte-identical output, so re-running changes
   * nothing unless the code actually changed.
   */
  stamp: {
    head: string;
    branch: string | null;
    dirty: boolean;
    /** Commit date of HEAD, not the time this ran. */
    headDate: string | null;
    toolVersion: string;
  };
  overview: {
    /**
     * Repository name. Taken from a root manifest when there is one, otherwise
     * from the directory the repository lives in — naming the whole project
     * after whichever sub-package sorted first described a monorepo as if the
     * other half of it did not exist.
     */
    name: string | null;
    version: string | null;
    /** Every package found, so a monorepo is visibly a monorepo. */
    packages: PackageSummary[];
    trackedFiles: number;
    commitsAnalysed: number;
    firstCommitAt: string | null;
    lastCommitAt: string | null;
    languages: LanguageSummary[];
    quadrantCounts: Record<Quadrant, number>;
  };
  commands: CommandFact[];
  /** Directories rolled into units, most depended-upon first. */
  modules: ModuleFact[];
  /** Dependencies between those modules, strongest first. */
  moduleEdges: ModuleEdge[];
  /** Documentation found in the repository, ranked by likely signal. */
  docs: DocFact[];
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
