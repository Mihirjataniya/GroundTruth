/**
 * Types for stage 1 (collect).
 *
 * Everything in here is a *derived fact*: something read out of git, the
 * filesystem, or a manifest. Nothing in this file may ever hold a value that
 * a model produced. Anything the collector could not determine belongs in
 * `gaps`, not in a field with a plausible default.
 */

export const COLLECT_SCHEMA_VERSION = 2;

export interface RepoMeta {
  /** Absolute path to the repository root (`git rev-parse --show-toplevel`). */
  root: string;
  /** Full SHA of HEAD. Every generated artifact is stamped with this. */
  head: string;
  /** Current branch name, or null when detached. */
  branch: string | null;
  /**
   * True when the clone is shallow. History-derived signals (churn,
   * co-change, file age) are truncated in that case, and a gap is recorded.
   */
  shallow: boolean;
  /** True when HEAD has uncommitted changes — the stamp does not describe the working tree. */
  dirty: boolean;
  /**
   * Commit date of HEAD, ISO. Used instead of wall-clock time anywhere the
   * output records when it describes: a generated-at timestamp would make
   * every run differ from the last, so the files could never settle and every
   * sync would show a change even when nothing about the repository had moved.
   */
  headDate: string | null;
}

export interface FileFact {
  /** Repo-relative path, forward slashes, as git reports it. */
  path: string;
  /** Lowercased extension including the dot, or '' when there is none. */
  ext: string;
  /** Size on disk in bytes, or null when the file could not be stat'd. */
  bytes: number | null;
}

export interface CommitFileChange {
  /**
   * Path as of HEAD. Renames are folded forward, so history for a file that
   * moved is attributed to where it lives now rather than splitting in two.
   */
  path: string;
  /** Lines added, or null for binary files (git reports `-`). */
  added: number | null;
  /** Lines deleted, or null for binary files. */
  deleted: number | null;
  /** Set when this change was a rename; the path the file had before it. */
  renamedFrom?: string;
}

export interface CommitFact {
  sha: string;
  /** Author timestamp, unix seconds. */
  at: number;
  authorEmail: string;
  subject: string;
  files: CommitFileChange[];
}

export interface EntryPointFact {
  /** Manifest field that declared it, e.g. 'main', 'bin.groundtruth', 'exports["."].import'. */
  field: string;
  /** Repo-relative path, resolved from the directory of the manifest that declared it. */
  path: string;
  /**
   * Whether that path is a tracked file. False almost always means the entry
   * points at build output that does not exist until the project is built —
   * worth knowing before treating it as a place to start reading.
   */
  tracked: boolean;
}

export interface PackageManifestFact {
  /** Repo-relative path to the package.json. */
  path: string;
  name: string | null;
  version: string | null;
  private: boolean;
  /** Declared module system. null when the field is absent, which means CommonJS by Node's rules. */
  type: 'module' | 'commonjs' | null;
  packageManager: string | null;
  engines: Record<string, string>;
  scripts: Record<string, string>;
  dependencies: string[];
  devDependencies: string[];
  peerDependencies: string[];
  optionalDependencies: string[];
  /** Workspace globs exactly as declared. Not expanded — the tracked file list already says which packages exist. */
  workspaceGlobs: string[];
  entryPoints: EntryPointFact[];
}

/**
 * Dependencies declared by a Python project.
 *
 * Kept separate from `PackageManifestFact` rather than folded into it. The two
 * look similar and are not: a `[project.scripts]` entry is a console script
 * installed on PATH, not something `npm run` executes, and reusing the shape
 * would let a later stage emit `npm run build` for a Python repository — the
 * exact kind of plausible guess this tool exists to refuse.
 */
export interface PythonManifestFact {
  /** Repo-relative path to the manifest. */
  path: string;
  kind: 'pyproject' | 'requirements' | 'pipfile';
  name: string | null;
  version: string | null;
  /** The `requires-python` constraint, verbatim. Null when unstated. */
  requiresPython: string | null;
  /** Distribution names only; version constraints and markers are dropped. */
  dependencies: string[];
  /** Extras and dev groups, which are declared but not installed by default. */
  optionalDependencies: string[];
}

export interface CiStepFact {
  name: string | null;
  /** Action reference for `uses:` steps. */
  uses: string | null;
  /** Shell body for `run:` steps. The strongest available evidence of how the project is really built and tested. */
  run: string | null;
}

export interface CiJobFact {
  id: string;
  name: string | null;
  runsOn: string | null;
  steps: CiStepFact[];
}

export interface CiWorkflowFact {
  path: string;
  name: string | null;
  /** Event names from `on:`. */
  triggers: string[];
  jobs: CiJobFact[];
}

export interface ToolingFacts {
  packages: PackageManifestFact[];
  /** Python projects and requirement files, which declare dependencies but no runnable scripts. */
  pythonPackages: PythonManifestFact[];
  workflows: CiWorkflowFact[];
  /**
   * Manifests and CI configs that were detected but not parsed by this version
   * (other ecosystems, other CI providers). Listed rather than ignored so their
   * absence from the output reads as "not supported yet", not "not present".
   */
  unparsed: string[];
}

/**
 * One file importing another, resolved to real tracked paths.
 *
 * Fan-in — how many files import a given file — is counted from these in a
 * later stage. An edge exists only when the specifier resolved to a file that
 * actually exists in the repository; anything else lands in `unresolved`.
 */
export interface ImportEdge {
  from: string;
  to: string;
  /** The specifier as written, kept so a surprising edge can be traced back. */
  via: string;
}

export interface ExternalImportFact {
  /** Package name, e.g. 'execa' or '@scope/pkg'. */
  name: string;
  /** True for Node built-ins such as `node:fs`. */
  builtin: boolean;
  /** Whether any manifest in the repo declares it as a dependency. */
  declared: boolean;
  /** How many files import it. */
  importedBy: number;
}

export interface UnresolvedImportFact {
  from: string;
  specifier: string;
  /** Machine-readable cause, e.g. 'target-missing', 'alias-target-missing'. */
  reason: string;
}

export interface ImportFacts {
  /** Language packs that ran, e.g. ['ts-js']. */
  packs: string[];
  /** Files actually read and scanned. */
  scannedFiles: number;
  /** Tracked files no pack claims, so they contribute no fan-in. */
  unclaimedFiles: number;
  edges: ImportEdge[];
  externals: ExternalImportFact[];
  unresolved: UnresolvedImportFact[];
  /**
   * Share of extracted specifiers that resolved to something — a file or a
   * package. Below 1 means fan-in understates reality by a knowable amount.
   */
  resolvedRatio: number;
}

/**
 * Something the run could not determine. Gaps are first-class output: a
 * missing signal must be visible, never silently absent or defaulted.
 */
export interface Gap {
  /** Stable machine-readable slug, e.g. 'shallow-clone', 'history-truncated'. */
  kind: string;
  /** Human-readable explanation of what is missing and why. */
  detail: string;
  /** Optional magnitude — how many items are affected. */
  count?: number;
}

export interface CollectResult {
  schemaVersion: number;
  /** ISO timestamp of the run. Not part of the reproducibility stamp. */
  collectedAt: string;
  repo: RepoMeta;
  /** Tracked files at HEAD, from `git ls-files`. Respects .gitignore for free. */
  files: FileFact[];
  /**
   * Documentation present on disk but not tracked by git.
   *
   * The one deliberate exception to tracked-files-only: teams routinely
   * gitignore their operations manual, and it is usually the single most
   * useful document in the repository. Kept separate from `files` because
   * these have no history, so no churn or age can be derived from them.
   */
  untrackedDocs: FileFact[];
  /** Manifests, entry points and CI config — how the project is run, tested and built. */
  tooling: ToolingFacts;
  /** Resolved import graph. Fan-in is derived from this. */
  imports: ImportFacts;
  /** Commits newest-first, non-merge, capped by the run's limits. */
  commits: CommitFact[];
  /** Rename edges observed while walking history, oldPath -> pathAtHead. */
  renames: Array<{ from: string; to: string; sha: string }>;
  gaps: Gap[];
}

export interface CollectOptions {
  /**
   * Max commits to walk. History is the expensive part on large repos, and an
   * unbounded walk makes runtime unpredictable. Truncation is recorded as a gap.
   */
  maxCommits?: number;
  /** Passed through to `git log --since`, e.g. '2 years ago'. */
  since?: string;
  /**
   * Paths excluded when deciding whether the working tree is dirty.
   *
   * groundtruth's own output would otherwise make the tree dirty the moment it
   * ran, which changes the recorded gaps, which changes the generated files —
   * so a second run would always differ from the first and the output could
   * never settle.
   */
  ignoreDirtyPaths?: string[];
  /**
   * Ceiling on total file-changes (one commit touching ten files is ten).
   *
   * Commit count is a poor proxy for cost: a repo of 5k commits touching two
   * files each is trivial, while 5k commits touching two hundred files each is
   * a hundred times the work. This is the axis that actually predicts memory,
   * so it is the axis the limit is expressed on. Hitting it truncates history
   * and records a gap rather than exhausting the heap.
   */
  maxFileChanges?: number;
}
