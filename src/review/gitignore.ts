import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type GitignoreOutcome = 'added' | 'already-present' | 'created';

/**
 * Keep generated reviews out of git.
 *
 * groundtruth does not own this file, so it only ever appends one line, and
 * only when that line is not already there. Nothing existing is rewritten,
 * reordered or removed — the rest of the file is somebody else's.
 *
 * The pattern is deliberately specific. A broader `*-review.md` would also
 * swallow a hand-written `security-review.md`, and silently gitignoring
 * someone's own file is the kind of failure nobody notices until it matters.
 */
export function ensureIgnored(root: string, patterns: string | string[]): GitignoreOutcome {
  const wanted = (Array.isArray(patterns) ? patterns : [patterns]).filter(Boolean);
  if (wanted.length === 0) return 'already-present';

  const file = path.join(root, '.gitignore');

  if (!existsSync(file)) {
    writeFileSync(file, `${wanted.join('\n')}\n`, 'utf8');
    return 'created';
  }

  // Only the lines that are genuinely absent are appended, so a file that
  // already carries one of them does not collect a duplicate of the other.
  const raw = readFileSync(file, 'utf8');
  const existing = new Set(raw.split('\n').map((line) => line.trim()));
  const missing = wanted.filter((p) => !existing.has(p));
  if (missing.length === 0) return 'already-present';

  const separator = raw.endsWith('\n') || raw === '' ? '' : '\n';
  writeFileSync(file, `${raw}${separator}${missing.join('\n')}\n`, 'utf8');
  return 'added';
}
