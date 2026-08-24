export const REVIEW_SCHEMA_VERSION = 1;

export type ChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface ChangedFile {
  /** Path as of the head commit. For a rename, where the file ended up. */
  path: string;
  status: ChangeStatus;
  /** Path before a rename. */
  renamedFrom?: string;
  /** Null for binary files, which git reports as `-`. */
  added: number | null;
  deleted: number | null;
}

export interface ReviewRange {
  /**
   * Merge base of the two refs, not the base ref itself.
   *
   * A pull request shows what the branch added since it diverged, not every
   * difference between the two tips. Comparing against the base tip directly
   * would report everything that landed on main while the branch was open as
   * though the branch had removed it.
   */
  base: string;
  head: string;
  /** The refs as the user wrote them. */
  baseRef: string;
  headRef: string;
}

export interface ReviewCommit {
  sha: string;
  at: number;
  authorEmail: string;
  subject: string;
  body: string;
}

/**
 * Files that would see a change to one of the edited files.
 *
 * Distance is hops through the import graph: 1 is a file that imports an
 * edited file directly, 2 is a file that imports one of those, and so on.
 */
export interface BlastTarget {
  path: string;
  distance: number;
}

export interface BlastRadius {
  /** The edited file this was computed from. */
  path: string;
  /** Files importing it directly. */
  direct: number;
  /** Distinct files reachable by any number of hops, within the depth limit. */
  total: number;
  /** The nearest reached files, closest first. */
  nearest: BlastTarget[];
  /** True when the walk hit its cap and the real number is higher. */
  truncated: boolean;
}

/**
 * A file that history says usually changes alongside an edited file, and is
 * not in this change.
 *
 * The ratio is directional on purpose: `together / commits touching the edited
 * file` answers "when that file changes, how often does this one change too",
 * which is the question a reviewer is actually asking. A symmetric score would
 * punish a test file for also changing on its own account.
 */
export interface Omission {
  /** The edited file. */
  path: string;
  /** The file that usually accompanies it but is absent here. */
  missing: string;
  /** Commits in which both changed. */
  together: number;
  /** Commits touching the edited file at all. */
  commits: number;
  /** together / commits, 0 to 1. */
  ratio: number;
}

export interface ReviewFacts {
  schemaVersion: number;
  range: ReviewRange;
  repoName: string | null;
  /**
   * Pull request metadata, when one was named and GitHub could be reached.
   *
   * Everything in here was written by a person. It states intent, which is a
   * claim to be checked against the diff — never a measurement.
   */
  pullRequest?: import('./github.js').PullRequestFacts | null;
  files: ChangedFile[];
  commits: ReviewCommit[];
  /** Per edited file, ordered by how far a change to it reaches. */
  blast: BlastRadius[];
  /** Files usually changed alongside these and absent here, strongest first. */
  omissions: Omission[];
  /**
   * Directory dependencies this change introduces that did not exist before.
   * Measured by rolling the new import edges up and subtracting the old map.
   */
  newModuleEdges: Array<{ from: string; to: string; via: string }>;
  /** Edited files nothing imports. For a new file, that means it is not wired in. */
  unreferenced: string[];
  /** External packages the change adds to a manifest. */
  addedDependencies: string[];
  /**
   * Text written by whoever opened the change that looks like an attempt to
   * steer whoever reviews it.
   *
   * Reported rather than removed. A silent defence leaves the reviewer unaware
   * that an attempt was made, and the attempt is itself a finding about the
   * change — arguably the most important one.
   */
  untrusted: import('../untrusted.js').UntrustedFinding[];
  gaps: import('../types.js').Gap[];
}
