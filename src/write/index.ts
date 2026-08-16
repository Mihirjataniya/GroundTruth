import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { ReducedRepo } from '../reduce/types.js';
import { applyBlock, readBlockSha, renderBlock, type BlockOutcome } from './block.js';
import { renderAgentBlock, renderOrientation } from './markdown.js';

export * from './block.js';
export { renderAgentBlock, renderOrientation } from './markdown.js';

export const DEFAULT_TARGETS = ['CLAUDE.md', 'AGENTS.md'];
export const DATA_FILE = '.groundtruth/repo.json';
export const ORIENTATION_FILE = 'ORIENTATION.md';
const CONFIG_FILE = '.groundtruth.json';

export interface WriteOptions {
  /**
   * Files to receive the managed block. Any markdown file works — the block is
   * an HTML comment, so no per-tool handling is needed and adding Cursor or
   * Copilot is a configuration line rather than code.
   */
  targets?: string[];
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

/** Read `.groundtruth.json` if present, so targets survive between runs. */
export function readConfig(root: string): { targets?: string[] } {
  const configPath = path.join(root, CONFIG_FILE);
  if (!existsSync(configPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const targets = Array.isArray(parsed.targets)
      ? parsed.targets.filter((t): t is string => typeof t === 'string')
      : undefined;
    return targets?.length ? { targets } : {};
  } catch {
    return {};
  }
}

/**
 * Stage 4: put the facts on disk.
 *
 * Three products: the data file an agent can read in full, a document a person
 * reads to orient themselves, and a generated block inside whatever files the
 * project's agents already load automatically.
 */
export function sync(root: string, reduced: ReducedRepo, opts: WriteOptions = {}): SyncResult {
  const targets = opts.targets ?? readConfig(root).targets ?? DEFAULT_TARGETS;
  const dryRun = opts.dryRun ?? false;
  const written: WrittenFile[] = [];

  const data = JSON.stringify(reduced, null, 2);
  written.push(writeWhole(root, DATA_FILE, data, dryRun));

  if (!opts.skipOrientation) {
    written.push(writeWhole(root, ORIENTATION_FILE, renderOrientation(reduced), dryRun));
  }

  const block = renderBlock(
    renderAgentBlock(reduced),
    reduced.stamp.head,
    reduced.stamp.headDate?.slice(0, 10) ?? 'unknown',
  );

  for (const target of targets) {
    const full = path.join(root, target);
    const existing = existsSync(full) ? readFileSync(full, 'utf8') : null;
    const result = applyBlock(existing, block, target);

    if (!dryRun && result.outcome !== 'unchanged') {
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, result.content, 'utf8');
    }
    written.push({
      path: target,
      outcome: result.outcome,
      bytes: Buffer.byteLength(result.content),
    });
  }

  return { written, dryRun };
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
  targets: string[] = DEFAULT_TARGETS,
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
    const sourceChanges = changed.filter((p) => !owned.has(p) && !p.startsWith('.groundtruth/'));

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

/** Files groundtruth writes itself, which therefore never count as source drift. */
function ownedPaths(targets: string[]): Set<string> {
  return new Set([DATA_FILE, ORIENTATION_FILE, ...targets]);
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
