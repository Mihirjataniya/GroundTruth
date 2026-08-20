import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { ReducedRepo } from '../reduce/types.js';
import { applyBlock, readBlockSha, renderBlock, type BlockOutcome } from './block.js';
import { BRIEF_FILE } from '../plan/types.js';
import { renderAgentBlock, renderOrientation, type BriefContext } from './markdown.js';
import { resolveTargets, type TargetSpec } from './targets.js';

export * from './block.js';
export * from './targets.js';
export { renderAgentBlock, renderOrientation } from './markdown.js';
export type { BriefContext } from './markdown.js';

export const DATA_FILE = '.groundtruth/repo.json';
export const ORIENTATION_FILE = 'ORIENTATION.md';
export { BRIEF_FILE } from '../plan/types.js';
export const PLAN_FILE = '.groundtruth/plan.md';

/**
 * Everything groundtruth writes lives here or is a named target, so this one
 * prefix covers the data file, the plan, the brief and the findings at once.
 */
export const OUTPUT_DIR = '.groundtruth';

export interface WriteOptions {
  /**
   * Files to receive the managed block. Any markdown file works — the block is
   * an HTML comment, so no per-tool handling is needed and adding Cursor or
   * Copilot is a configuration line rather than code.
   *
   * Plain strings are accepted for the common case; a `TargetSpec` additionally
   * carries the frontmatter to use if the file has to be created.
   */
  targets?: Array<string | TargetSpec>;
  /** Report what would change without touching anything. */
  dryRun?: boolean;
  /** Skip ORIENTATION.md, e.g. when only agent files are wanted. */
  skipOrientation?: boolean;
}

export interface WrittenFile {
  path: string;
  outcome: BlockOutcome;
  bytes: number;
}

export interface SyncResult {
  written: WrittenFile[];
  dryRun: boolean;
}

/**
 * Stage 4: put the facts on disk.
 *
 * Three products: the data file an agent can read in full, a document a person
 * reads to orient themselves, and a generated block inside whatever files the
 * project's agents already load automatically.
 */
export function sync(root: string, reduced: ReducedRepo, opts: WriteOptions = {}): SyncResult {
  const targets = normaliseTargets(opts.targets) ?? resolveTargets({ root });
  const dryRun = opts.dryRun ?? false;
  const written: WrittenFile[] = [];

  const data = JSON.stringify(reduced, null, 2);
  written.push(writeWhole(root, DATA_FILE, data, dryRun));

  if (!opts.skipOrientation) {
    written.push(writeWhole(root, ORIENTATION_FILE, renderOrientation(reduced), dryRun));
  }

  const block = renderBlock(
    renderAgentBlock(reduced, readBrief(root, reduced.stamp.head)),
    reduced.stamp.head,
    reduced.stamp.headDate?.slice(0, 10) ?? 'unknown',
  );

  for (const target of targets) {
    const full = path.join(root, target.path);
    const existing = existsSync(full) ? readFileSync(full, 'utf8') : null;
    const result = applyBlock(existing, block, target.path, target.header);

    if (!dryRun && result.outcome !== 'unchanged') {
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, result.content, 'utf8');
    }
    written.push({
      path: target.path,
      outcome: result.outcome,
      bytes: Buffer.byteLength(result.content),
    });
  }

  return { written, dryRun };
}

/** Accept either shape from callers; undefined means "nothing was asked for". */
function normaliseTargets(targets: WriteOptions['targets']): TargetSpec[] | undefined {
  if (targets === undefined) return undefined;
  return targets.map((t) => (typeof t === 'string' ? { path: t } : t));
}

export type StaleReason = 'missing' | 'stale' | 'dirty' | 'current';

export interface CheckResult {
  reason: StaleReason;
  /** SHA the generated files were built from, if any were found. */
  stampedSha: string | null;
  currentSha: string;
  detail: string;
}

/**
 * Report whether the generated files still describe the repository.
 *
 * Staleness is judged on whether the *source* moved, not on whether HEAD did.
 * Committing the generated files necessarily advances HEAD past the commit
 * they were stamped with, so a plain SHA comparison would call them stale the
 * instant they were committed — and the tool could never reach a settled
 * state. Changes confined to its own output do not count.
 */
export async function check(
  root: string,
  currentSha: string,
  dirty: boolean,
  diffNames: (from: string, to: string) => Promise<string[] | null>,
  // Defaults to the configured targets rather than the built-in ones. A project
  // pointed at Cursor or Copilot writes its block to a file this function has
  // never heard of, and every such file would then be counted as source drift —
  // leaving `check` permanently stale from the moment the block was committed.
  targets: Array<string | TargetSpec> = resolveTargets({ root }),
): Promise<CheckResult> {
  const dataPath = path.join(root, DATA_FILE);
  if (!existsSync(dataPath)) {
    return {
      reason: 'missing',
      stampedSha: null,
      currentSha,
      detail: `No ${DATA_FILE} found. Run \`groundtruth sync\` to generate it.`,
    };
  }

  let stampedSha: string | null = null;
  try {
    const parsed = JSON.parse(readFileSync(dataPath, 'utf8')) as ReducedRepo;
    stampedSha = parsed.stamp?.head ?? null;
  } catch {
    stampedSha = null;
  }
  if (!stampedSha) {
    const orientation = path.join(root, ORIENTATION_FILE);
    if (existsSync(orientation)) stampedSha = readBlockSha(readFileSync(orientation, 'utf8'));
  }

  if (stampedSha !== currentSha) {
    const changed = stampedSha ? await diffNames(stampedSha, currentSha) : null;

    if (changed === null) {
      return {
        reason: 'stale',
        stampedSha,
        currentSha,
        detail: `Generated from ${stampedSha?.slice(0, 12) ?? 'an unknown commit'}, which is not reachable from HEAD ${currentSha.slice(0, 12)} — the branch was rebased or rewritten. Run \`groundtruth sync\`.`,
      };
    }

    const owned = ownedPaths(targets);
    const sourceChanges = changed.filter((p) => !owned.has(p) && !p.startsWith(`${OUTPUT_DIR}/`));

    if (sourceChanges.length > 0) {
      return {
        reason: 'stale',
        stampedSha,
        currentSha,
        detail: `${sourceChanges.length} file${sourceChanges.length === 1 ? '' : 's'} changed since ${stampedSha!.slice(0, 12)} (e.g. ${sourceChanges.slice(0, 3).join(', ')}). Run \`groundtruth sync\`.`,
      };
    }
  }

  if (dirty) {
    return {
      reason: 'dirty',
      stampedSha,
      currentSha,
      detail: `Matches HEAD ${currentSha.slice(0, 12)}, but the working tree has uncommitted changes that are not reflected.`,
    };
  }

  return {
    reason: 'current',
    stampedSha,
    currentSha,
    detail: `Up to date with ${currentSha.slice(0, 12)}.`,
  };
}

/**
 * Read the standing brief an agent wrote, if there is one.
 *
 * The brief is stamped with the commit it was written from, so a reader can
 * tell a current conclusion from one made against code that has since moved.
 * Presenting a stale conclusion as current is the one way this file becomes
 * worse than having no brief at all.
 */
export function readBrief(root: string, currentSha: string): BriefContext | null {
  const file = path.join(root, BRIEF_FILE);
  if (!existsSync(file)) return null;

  const raw = readFileSync(file, 'utf8');
  // Deliberately permissive about what a stamp looks like. A stricter pattern
  // that failed to match would fall through to "current", which is the
  // dangerous direction — a stale conclusion presented as fresh is worse than
  // no brief at all. Any token that differs from HEAD counts as moved on.
  const stamped = /<!--\s*groundtruth:brief sha=(\S+)\s*-->/.exec(raw);
  const head = stamped?.[1] ?? currentSha;

  return {
    markdown: raw.replace(/<!--\s*groundtruth:brief[^>]*-->\s*/g, '').trim(),
    head,
    stale: head !== currentSha,
  };
}

/**
 * Stamp a newly written brief with the commit it describes.
 *
 * Only ever stamps a brief that has none. The stamp records when an agent
 * wrote the conclusions, and re-stamping on every sync would mark a
 * months-old brief as current every time the tool ran — silently destroying
 * the one signal that tells a reader the conclusions predate the code.
 *
 * Written here rather than asked of the agent because an agent that forgets
 * the stamp produces a brief that claims to be current forever, and the tool
 * already knows the commit.
 */
export function stampBrief(root: string, sha: string): boolean {
  const file = path.join(root, BRIEF_FILE);
  if (!existsSync(file)) return false;

  const raw = readFileSync(file, 'utf8');
  if (/<!--\s*groundtruth:brief sha=\S+\s*-->/.test(raw)) return false;

  writeFileSync(file, `<!-- groundtruth:brief sha=${sha} -->\n${raw.trimStart()}`, 'utf8');
  return true;
}

/** Files groundtruth writes itself, which therefore never count as source drift. */
function ownedPaths(targets: Array<string | TargetSpec>): Set<string> {
  return new Set([
    DATA_FILE,
    ORIENTATION_FILE,
    ...targets.map((t) => (typeof t === 'string' ? t : t.path)),
  ]);
}

function writeWhole(root: string, relative: string, content: string, dryRun: boolean): WrittenFile {
  const full = path.join(root, relative);
  const existing = existsSync(full) ? readFileSync(full, 'utf8') : null;
  const outcome: BlockOutcome =
    existing === null ? 'created' : existing === content ? 'unchanged' : 'replaced';

  if (!dryRun && outcome !== 'unchanged') {
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }

  return { path: relative, outcome, bytes: Buffer.byteLength(content) };
}
