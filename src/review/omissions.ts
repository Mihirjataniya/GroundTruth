import type { CommitFact } from '../types.js';
import type { Omission } from './types.js';

export interface OmissionOptions {
  /** Commits touching more files than this are ignored, as in co-change. */
  largeCommitThreshold: number;
  /** Times two files must have moved together before the pattern is trusted. */
  minSupport: number;
  /** Share of the edited file's history the partner must appear in. */
  minRatio: number;
  /** Only these paths are considered as partners — normally files tracked at HEAD. */
  eligible: Set<string>;
}

export const OMISSION_DEFAULTS = {
  largeCommitThreshold: 50,
  minSupport: 3,
  minRatio: 0.6,
} as const;

/** Reported per edited file, so one busy file cannot fill the whole list. */
const MAX_PER_FILE = 5;
const MAX_TOTAL = 40;

/**
 * Files history says usually accompany the edited ones, and that are absent here.
 *
 * This is the one review signal that comes from nowhere else. A diff shows what
 * changed; the import graph shows what depends on it; neither can say "the last
 * thirty-eight times this file was touched, that other file was touched too".
 *
 * The score is directional — `together / commits touching the edited file` —
 * because the question is "when this changes, what normally changes with it".
 * A symmetric score would rank a test file lower for the sin of also having a
 * life of its own, which is exactly backwards.
 */
export function computeOmissions(
  changedPaths: string[],
  commits: CommitFact[],
  opts: OmissionOptions,
): Omission[] {
  const changed = new Set(changedPaths);
  if (changed.size === 0) return [];

  /** edited file -> commits touching it */
  const commitCount = new Map<string, number>();
  /** `edited\0partner` -> commits touching both */
  const together = new Map<string, number>();

  for (const commit of commits) {
    const files = [...new Set(commit.files.map((f) => f.path))];

    // A mass rename or a format sweep pairs everything with everything and
    // says nothing about which files belong together.
    if (files.length > opts.largeCommitThreshold) continue;

    const edited = files.filter((f) => changed.has(f));
    if (edited.length === 0) continue;

    for (const file of edited) commitCount.set(file, (commitCount.get(file) ?? 0) + 1);

    for (const file of edited) {
      for (const other of files) {
        if (other === file || changed.has(other)) continue;
        if (!opts.eligible.has(other)) continue;
        const key = `${file}\0${other}`;
        together.set(key, (together.get(key) ?? 0) + 1);
      }
    }
  }

  const all: Omission[] = [];
  for (const [key, count] of together) {
    if (count < opts.minSupport) continue;
    const sep = key.indexOf('\0');
    const path = key.slice(0, sep);
    const missing = key.slice(sep + 1);

    const commitsForFile = commitCount.get(path) ?? 0;
    if (commitsForFile === 0) continue;

    const ratio = count / commitsForFile;
    if (ratio < opts.minRatio) continue;

    all.push({ path, missing, together: count, commits: commitsForFile, ratio: round(ratio) });
  }

  all.sort(
    (a, b) =>
      b.ratio - a.ratio ||
      b.together - a.together ||
      a.path.localeCompare(b.path) ||
      a.missing.localeCompare(b.missing),
  );

  // Capped per edited file first, so one file with a long tail of companions
  // cannot crowd out the single strong signal on another.
  const perFile = new Map<string, number>();
  const kept: Omission[] = [];
  for (const omission of all) {
    const used = perFile.get(omission.path) ?? 0;
    if (used >= MAX_PER_FILE) continue;
    perFile.set(omission.path, used + 1);
    kept.push(omission);
    if (kept.length >= MAX_TOTAL) break;
  }

  return kept;
}

function round(n: number): number {
  return Number(n.toFixed(3));
}
