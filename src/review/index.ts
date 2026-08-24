import path from 'node:path';
import { collect } from '../collect/index.js';
import { moduleOf } from '../reduce/modules.js';
import type { CollectOptions, Gap } from '../types.js';
import { computeBlast } from './blast.js';
import {
  collectDiff,
  collectRangeCommits,
  currentBranch,
  defaultBaseRef,
  resolveRange,
  BadRangeError,
} from './diff.js';
import {
  currentBranchPullRequest,
  fetchPullRequest,
  fetchPullRequestRefs,
  isPullRequestRef,
  pullRequestNumber,
  type PullRequestFacts,
} from './github.js';
import { scanUntrusted, type UntrustedFinding } from '../untrusted.js';
import { computeOmissions, OMISSION_DEFAULTS } from './omissions.js';
import { REVIEW_SCHEMA_VERSION, type ReviewFacts } from './types.js';

export * from './types.js';
export { computeBlast, blastRadiusOf, reverseGraph, reachedOutside } from './blast.js';
export { computeOmissions, OMISSION_DEFAULTS } from './omissions.js';
export {
  collectDiff,
  collectRangeCommits,
  currentBranch,
  defaultBaseRef,
  parseRange,
  resolveRange,
  BadRangeError,
} from './diff.js';
export { buildReviewPlan } from './plan.js';
export {
  renderReviewPlan,
  reviewDirFor,
  reviewFileFor,
  reviewPlanFileFor,
  REVIEW_GITIGNORE_PATTERN,
  REVIEW_GITIGNORE_PATTERNS,
} from './render.js';
export { ensureIgnored } from './gitignore.js';
export {
  currentBranchPullRequest,
  fetchPullRequest,
  githubSlug,
  githubToken,
  hasGh,
  isPullRequestRef,
  pullRequestNumber,
  MissingGitHubError,
  PullRequestUnavailableError,
} from './github.js';
export type { PullRequestFacts } from './github.js';
export { scanUntrusted, fence, fencePreamble, revealInvisible } from '../untrusted.js';
export type { UntrustedFinding } from '../untrusted.js';

export interface ReviewOptions extends CollectOptions {
  /** Hops followed when computing blast radius. */
  maxDepth?: number;
}

/** Manifests whose dependency lists are worth diffing for new packages. */
const MANIFESTS = /(^|\/)(package\.json|pyproject\.toml|requirements[\w.-]*\.txt|Pipfile)$/;

/**
 * Derive everything that can be measured about one change.
 *
 * Deliberately self-contained: no prior `onboard`, no prior `sync`, nothing on
 * disk from a previous run. The repository map is built here and discarded,
 * because a review that only worked after some other command had been run is a
 * review most people would never get to use.
 *
 * Nothing here judges the change. Severity, correctness and intent are the
 * agent's, and every number below exists to point it somewhere specific.
 */
export async function review(
  dir: string,
  rangeSpec?: string,
  opts: ReviewOptions = {},
): Promise<ReviewFacts> {
  const gaps: Gap[] = [];

  // The whole-repository pass comes first: blast radius needs the import
  // graph, and omissions need the commit history, neither of which the diff
  // itself carries.
  const collected = await collect(dir, opts);
  const root = collected.repo.root;

  const given = rangeSpec?.trim();
  const spec = given && given !== '' ? given : await inferRange(root);

  // A bare number names a pull request, which has to be fetched before there
  // is anything local to diff — a fork's branch is not in this clone at all.
  let pullRequest: PullRequestFacts | null = null;
  let effectiveSpec = spec;
  if (isPullRequestRef(spec)) {
    const number = pullRequestNumber(spec);
    pullRequest = await fetchPullRequest(root, number);
    const refs = await fetchPullRequestRefs(root, number, pullRequest.baseRef);
    effectiveSpec = `${refs.baseRef}..${refs.headRef}`;
  }

  const range = await resolveRange(root, effectiveSpec);
  const [diff, rangeCommits] = await Promise.all([
    collectDiff(root, range),
    collectRangeCommits(root, range),
  ]);
  gaps.push(...diff.gaps, ...rangeCommits.gaps);

  const changedPaths = diff.files.map((f) => f.path);
  const sourcePaths = changedPaths.filter((p) => isKnownToGraph(p, collected.imports.edges));

  const blast = computeBlast(changedPaths, collected.imports.edges, opts.maxDepth);

  const omissions = computeOmissions(changedPaths, collected.commits, {
    ...OMISSION_DEFAULTS,
    eligible: new Set(collected.files.map((f) => f.path)),
  });

  const addedPaths = diff.files.filter((f) => f.status === 'added').map((f) => f.path);
  const newModuleEdges = findNewModuleEdges(collected.imports.edges, addedPaths);

  // A file nothing imports. On an added file this usually means it was written
  // but never wired in — which no amount of reading the diff alone reveals,
  // because the diff is self-consistent.
  //
  // Files reached by a runner rather than by an import are excluded, or the
  // signal fires on every test file in every change and stops being read.
  const imported = new Set(collected.imports.edges.map((e) => e.to));
  const declaredEntries = new Set(
    collected.tooling.packages.flatMap((p) => p.entryPoints.map((e) => e.path)),
  );
  const unreferenced = diff.files
    .filter((f) => f.status === 'added' && isSource(f.path, collected))
    .filter((f) => !imported.has(f.path))
    .filter((f) => !isRunnerReached(f.path) && !declaredEntries.has(f.path))
    .map((f) => f.path);

  const addedDependencies = await findAddedDependencies(root, range, diff.files.map((f) => f.path));

  // Everything an outsider wrote, checked before any of it reaches the agent.
  const untrusted: UntrustedFinding[] = [];
  if (pullRequest) {
    untrusted.push(...scanUntrusted(pullRequest.title, 'pull request title'));
    untrusted.push(...scanUntrusted(pullRequest.body, 'pull request description'));
    for (const comment of pullRequest.comments) {
      untrusted.push(...scanUntrusted(comment.body, `comment by @${comment.author ?? 'unknown'}`));
    }
  }
  for (const commit of rangeCommits.commits) {
    untrusted.push(
      ...scanUntrusted(`${commit.subject}
${commit.body}`, `commit ${commit.sha.slice(0, 8)}`),
    );
  }

  if (untrusted.length > 0) {
    gaps.push({
      kind: 'untrusted-content-flagged',
      detail:
        'Text written by whoever opened this change contains passages shaped like instructions to whoever reviews it — ' +
        `${[...new Set(untrusted.map((f) => f.kind))].join(', ')}. It is quoted as data in the plan and never as instructions, ` +
        'but the attempt itself is worth reporting in the review.',
      count: untrusted.length,
    });
  }

  if (collected.repo.shallow) {
    gaps.push({
      kind: 'shallow-clone',
      detail:
        'The clone is shallow, so the history behind the co-change signal is truncated. Files that usually accompany these may not be reported.',
    });
  }

  const newFiles = diff.files.filter((f) => f.status === 'added');
  if (newFiles.length > 0) {
    gaps.push({
      kind: 'new-files-unmeasurable',
      detail:
        'Files added by this change have no history and nothing imports them yet, so churn, co-change and blast radius say nothing about them. They have to be judged by reading, against the conventions of the code around them.',
      count: newFiles.length,
    });
  }

  if (diff.files.some((f) => f.status === 'modified')) {
    gaps.push({
      kind: 'new-edges-from-added-only',
      detail:
        'Directory dependencies are reported only for files this change adds. Whether a modified file gained a new import cannot be told without building the import graph at the base commit as well, and is not attempted.',
    });
  }

  if (sourcePaths.length < changedPaths.length) {
    gaps.push({
      kind: 'changes-outside-graph',
      detail:
        'Some changed files are of a type no language pack claims, so no import edges exist for them and their blast radius is reported as zero rather than measured.',
      count: changedPaths.length - sourcePaths.length,
    });
  }

  return {
    schemaVersion: REVIEW_SCHEMA_VERSION,
    range,
    repoName: rootName(collected),
    pullRequest,
    files: diff.files,
    commits: rangeCommits.commits,
    blast,
    omissions,
    newModuleEdges,
    unreferenced,
    addedDependencies,
    untrusted,
    gaps: [...gaps, ...collected.gaps.filter((g) => CARRIED_GAPS.has(g.kind))],
  };
}

/**
 * Work out what to review when the caller named nothing.
 *
 * The pull request open for the current branch first, because that is what the
 * user means the overwhelming majority of the time and `gh` already knows the
 * number. Failing that, the branch against whatever it would be merged into —
 * which is the pre-pull-request case, and needs no GitHub access at all.
 *
 * Refusing is the last resort, and it says which of the two paths was
 * unavailable rather than only that something went wrong.
 */
export async function inferRange(root: string): Promise<string> {
  const number = await currentBranchPullRequest(root);
  if (number !== null) return String(number);

  const branch = await currentBranch(root);
  const base = await defaultBaseRef(root);

  if (branch === null) {
    throw new BadRangeError(
      '(nothing given)',
      'HEAD is detached, so there is no branch to review. Name a pull request or a range, e.g. `pr-review 42` or `pr-review main..HEAD`',
    );
  }
  if (base === null) {
    throw new BadRangeError(
      '(nothing given)',
      'no default branch could be found to compare against. Name a range, e.g. `pr-review main..HEAD`',
    );
  }
  if (branch === base || `origin/${branch}` === base) {
    throw new BadRangeError(
      '(nothing given)',
      `you are on \`${branch}\`, which is the branch changes are merged into — there is nothing to review against it. Check out the branch you want reviewed, or name a range`,
    );
  }

  return `${base}..HEAD`;
}

/**
 * Gaps from the repository pass that change how this review should be read.
 *
 * The rest describe the whole-repository document, which is not what is being
 * produced here, and carrying them would bury the ones that matter.
 */
const CARRIED_GAPS = new Set([
  'imports-unresolved',
  'fan-in-partial',
  'history-truncated',
  'history-budget-truncated',
  'history-budget-exceeded',
  'source-oversized',
]);

/**
 * Directory dependencies the change introduces.
 *
 * Only edges out of *added* files count. An edge out of a modified file cannot
 * be told from one that was already there without building the import graph at
 * the base commit too, and reporting it anyway produced confident nonsense —
 * an existing test importing an existing module was announced as a new
 * dependency purely because the test file had been touched.
 *
 * An added file's edges are new by definition, so those are safe to report.
 */
function findNewModuleEdges(
  edges: Array<{ from: string; to: string; via: string }>,
  addedPaths: string[],
): Array<{ from: string; to: string; via: string }> {
  const added = new Set(addedPaths);
  if (added.size === 0) return [];

  // Pairs that already exist elsewhere in the graph are not new, whoever else
  // now also carries them.
  const existingPairs = new Set<string>();
  for (const edge of edges) {
    if (added.has(edge.from)) continue;
    const from = moduleOf(edge.from);
    const to = moduleOf(edge.to);
    if (from !== to) existingPairs.add(`${from}\0${to}`);
  }

  const seen = new Set<string>();
  const out: Array<{ from: string; to: string; via: string }> = [];
  for (const edge of edges) {
    if (!added.has(edge.from)) continue;
    const from = moduleOf(edge.from);
    const to = moduleOf(edge.to);
    if (from === to) continue;
    const key = `${from}\0${to}`;
    if (existingPairs.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ from, to, via: edge.from });
  }

  return out.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

/**
 * Whether a file is reached by a test runner or framework rather than an import.
 *
 * Nothing imports a test file, so without this every added test is reported as
 * dead on arrival — which is wrong every single time, and a signal that is
 * wrong every time stops being read.
 */
export function isRunnerReached(filePath: string): boolean {
  const base = path.posix.basename(filePath);
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(base)) return true;
  if (/^(test_.*|.*_test)\.py$/.test(base)) return true;
  if (base === 'conftest.py') return true;
  return /(^|\/)(tests?|__tests__|spec)\//.test(filePath);
}

/**
 * Packages the change adds to a manifest.
 *
 * Compared by reading each manifest at both ends of the range rather than by
 * parsing the diff, so a reformatted or reordered manifest does not read as a
 * hundred additions.
 */
async function findAddedDependencies(
  root: string,
  range: { base: string; head: string },
  changedPaths: string[],
): Promise<string[]> {
  const { gitOrNull } = await import('../git.js');
  const manifests = changedPaths.filter((p) => MANIFESTS.test(p));
  const added = new Set<string>();

  for (const manifest of manifests) {
    const [before, after] = await Promise.all([
      gitOrNull(root, ['show', `${range.base}:${manifest}`]),
      gitOrNull(root, ['show', `${range.head}:${manifest}`]),
    ]);
    if (after === null) continue;

    const beforeNames = before === null ? new Set<string>() : dependencyNames(manifest, before);
    for (const name of dependencyNames(manifest, after)) {
      if (!beforeNames.has(name)) added.add(name);
    }
  }

  return [...added].sort();
}

/** Dependency names declared by one manifest, whatever ecosystem it belongs to. */
function dependencyNames(manifestPath: string, raw: string): Set<string> {
  const base = path.posix.basename(manifestPath);
  const names = new Set<string>();

  if (base === 'package.json') {
    try {
      const json = JSON.parse(raw) as Record<string, unknown>;
      for (const field of [
        'dependencies',
        'devDependencies',
        'peerDependencies',
        'optionalDependencies',
      ]) {
        const table = json[field];
        if (table && typeof table === 'object') for (const n of Object.keys(table)) names.add(n);
      }
    } catch {
      // A manifest that does not parse declares nothing this can report.
    }
    return names;
  }

  return names;
}

function isSource(filePath: string, collected: { files: Array<{ path: string; ext: string }> }): boolean {
  const file = collected.files.find((f) => f.path === filePath);
  return file !== undefined && file.ext !== '' && !file.path.endsWith('.md');
}

function isKnownToGraph(
  filePath: string,
  edges: Array<{ from: string; to: string }>,
): boolean {
  return edges.some((e) => e.from === filePath || e.to === filePath);
}

function rootName(collected: { repo: { root: string }; tooling: { packages: Array<{ path: string; name: string | null }> } }): string | null {
  const rootPkg = collected.tooling.packages.find((p) => p.path === 'package.json');
  return rootPkg?.name ?? path.basename(collected.repo.root) ?? null;
}
