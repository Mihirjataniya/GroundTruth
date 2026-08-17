import path from 'node:path';
import type { CollectResult } from '../types.js';
import type { DocFact, FileMetrics } from './types.js';

/** Extensions that mean "written to be read" on their own. */
const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.rst', '.adoc']);

/**
 * Extensions that only count when the name also says documentation.
 *
 * `.txt` alone catches `robots.txt`, which is configuration a crawler reads —
 * not something that tells a person what the project is.
 */
const CONDITIONAL_EXTENSIONS = new Set(['.txt', '']);

/**
 * Names that signal a document written to be read, rather than one that
 * happens to be markdown.
 */
const CONVENTIONAL = [
  'readme',
  'contributing',
  'architecture',
  'deployment',
  'deploy',
  'setup',
  'install',
  'getting-started',
  'development',
  'changelog',
  'usage',
  'api',
  'security',
  'testing',
];

/**
 * Directories whose contents are working material rather than documentation.
 *
 * One real repository kept a chat transcript and a scaffolded theme file under
 * a `__design_temp/` directory. Both are markdown, neither describes the
 * system, and sending an agent to read them costs context and teaches it that
 * the list is not worth trusting.
 */
const NOISE_SEGMENTS = ['node_modules', 'vendor', 'fixtures', '__snapshots__', 'templates'];
const NOISE_PATTERN = /(^|\/)(\.|__|temp|tmp|draft|scratch|archive|old)/i;

/**
 * This tool's own output.
 *
 * Excluded because reading them is circular: an agent handed last run's
 * conclusions as if they were independent documentation would take its own
 * output as corroboration, and an error written once would harden every time
 * the investigation ran again. The standing brief already reaches the agent
 * through the managed block — it does not need to arrive twice, dressed as a
 * source.
 */
const OWN_OUTPUT = new Set(['ORIENTATION.md', 'CLAUDE.md', 'AGENTS.md']);

function isOwnOutput(filePath: string): boolean {
  return OWN_OUTPUT.has(filePath) || filePath.startsWith('.groundtruth/');
}

const MAX_DOCS = 20;

/**
 * Find the documentation worth handing to an agent, and say how much the code
 * has moved since each piece was written.
 *
 * Ordering is by likely signal — position, conventional naming, size — because
 * an agent given twenty files reads the first few properly and skims the rest.
 * The ordering is a guess about *attention*, not a claim about correctness;
 * whether a document is still true is what `commitsSince` is for.
 */
export function summariseDocs(collected: CollectResult, metrics: FileMetrics[]): DocFact[] {
  const byPath = new Map(metrics.map((m) => [m.path, m]));
  const commitTimes = collected.commits.map((c) => c.at).sort((a, b) => a - b);

  // A document beside a manifest sits at a package root. Depth alone cannot
  // tell `client/README.md` from `guides/style.md` — both are one level down,
  // but only one of them introduces a package.
  const packageDirs = new Set(
    collected.tooling.packages.map((p) => path.posix.dirname(p.path)),
  );

  const docs: DocFact[] = [];
  // Untracked documents come first in the scan because they are frequently the
  // operations manual a team deliberately kept out of git.
  const candidates = [
    ...collected.untrackedDocs.map((f) => ({ file: f, tracked: false })),
    ...collected.files.map((f) => ({ file: f, tracked: true })),
  ];

  for (const { file, tracked } of candidates) {
    if (!isDoc(file.path, file.ext)) continue;
    if (isNoise(file.path) || isOwnOutput(file.path)) continue;

    const metric = tracked ? byPath.get(file.path) : undefined;
    const lastChangedAt = metric?.lastChangedAt ?? null;
    const dir = path.posix.dirname(file.path);

    docs.push({
      path: file.path,
      bytes: file.bytes,
      tracked,
      lastChangedAt,
      // An untracked file has no history, so no drift can be computed. Zero
      // would read as "current", which is a claim nothing supports.
      commitsSince: tracked ? commitsAfter(commitTimes, lastChangedAt) : null,
      topLevel: dir === '.' || packageDirs.has(dir),
      conventional: isConventional(file.path),
    });
  }

  return docs.sort(compareSignal).slice(0, MAX_DOCS);
}

function isDoc(filePath: string, ext: string): boolean {
  if (DOC_EXTENSIONS.has(ext)) return true;
  // `.txt` and extension-less files count only when conventionally named —
  // CHANGELOG, INSTALL — so configuration like robots.txt stays out.
  return CONDITIONAL_EXTENSIONS.has(ext) && isConventional(filePath);
}

function isConventional(filePath: string): boolean {
  const base = path.posix.basename(filePath).toLowerCase().replace(/\.[^.]+$/, '');
  return CONVENTIONAL.some((name) => base === name || base.startsWith(`${name}.`));
}

function isNoise(filePath: string): boolean {
  const segments = filePath.split('/').slice(0, -1);
  if (segments.some((s) => NOISE_SEGMENTS.includes(s.toLowerCase()))) return true;
  return segments.some((s) => NOISE_PATTERN.test(s));
}


/**
 * How many commits landed after this document was last touched.
 *
 * Day resolution, since that is all a date carries: a document edited on the
 * same day as later commits is counted as keeping up with them rather than
 * being behind.
 */
function commitsAfter(sortedTimes: number[], lastChangedAt: string | null): number {
  if (!lastChangedAt || sortedTimes.length === 0) return 0;
  const cutoff = Date.parse(`${lastChangedAt}T23:59:59Z`) / 1000;
  if (Number.isNaN(cutoff)) return 0;

  let lo = 0;
  let hi = sortedTimes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedTimes[mid]! <= cutoff) lo = mid + 1;
    else hi = mid;
  }
  return sortedTimes.length - lo;
}

function compareSignal(a: DocFact, b: DocFact): number {
  if (a.topLevel !== b.topLevel) return a.topLevel ? -1 : 1;
  if (a.conventional !== b.conventional) return a.conventional ? -1 : 1;
  // Among equals, a longer document usually carries more than a stub.
  if ((b.bytes ?? 0) !== (a.bytes ?? 0)) return (b.bytes ?? 0) - (a.bytes ?? 0);
  return a.path.localeCompare(b.path);
}
