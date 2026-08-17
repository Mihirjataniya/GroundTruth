import { stat } from 'node:fs/promises';
import path from 'node:path';
import { gitOrNull } from '../git.js';
import type { FileFact, Gap } from '../types.js';

/**
 * Extensions worth looking for outside git's index.
 *
 * Deliberately narrow. Tracked-files-only is the right rule for source — it is
 * what keeps build output and vendored trees out of every measurement — and
 * this exception exists for one reason: documentation is routinely and
 * deliberately gitignored.
 */
const DOC_PATTERNS = ['*.md', '*.mdx', '*.rst', '*.adoc'];

/** Untracked documents this deep are working notes, not the operations manual. */
const MAX_DEPTH = 3;
const MAX_DOCS = 40;

const NOISE = /(^|\/)(node_modules|vendor|dist|build|out|coverage|\.next|\.venv|venv|target)(\/|$)/i;

/**
 * Find documentation that exists on disk but not in git.
 *
 * One real repository kept its entire operations manual in a gitignored
 * `DEPLOYMENT.md` — 14 KB describing the deployment the CI workflow only
 * gestures at — alongside a gitignored `CLAUDE.md`. Both were invisible to a
 * tracked-files-only pass, and both were the most useful documents present.
 * Teams gitignore documentation for ordinary reasons: it holds internal notes,
 * or hostnames, or it is generated, or it is simply personal.
 *
 * Their absence from git also means they have no history, so nothing can be
 * said about whether they have kept pace with the code. That is reported, not
 * papered over.
 */
export async function collectUntrackedDocs(
  root: string,
): Promise<{ docs: FileFact[]; gaps: Gap[] }> {
  const seen = new Set<string>();
  const found: string[] = [];

  // Two passes: files git simply does not know about, and files it has been
  // told to ignore. The second is where deliberately-excluded docs live.
  for (const args of [
    ['ls-files', '--others', '--exclude-standard', '-z', '--', ...DOC_PATTERNS],
    ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...DOC_PATTERNS],
  ]) {
    const raw = await gitOrNull(root, args);
    if (raw === null) continue;
    for (const p of raw.split('\0')) {
      if (!p || seen.has(p)) continue;
      seen.add(p);
      if (NOISE.test(p)) continue;
      if (p.split('/').length - 1 > MAX_DEPTH) continue;
      found.push(p);
    }
  }

  const capped = found.sort().slice(0, MAX_DOCS);
  const docs: FileFact[] = [];
  for (const p of capped) {
    let bytes: number | null = null;
    try {
      bytes = (await stat(path.join(root, p))).size;
    } catch {
      continue;
    }
    docs.push({ path: p, ext: path.extname(p).toLowerCase(), bytes });
  }

  const gaps: Gap[] = [];
  if (docs.length > 0) {
    gaps.push({
      kind: 'docs-untracked',
      detail: `Documentation exists on disk but is not tracked by git (${docs
        .slice(0, 4)
        .map((d) => d.path)
        .join(', ')}${docs.length > 4 ? ', …' : ''}). It has no commit history, so nothing can be said about whether it has kept pace with the code.`,
      count: docs.length,
    });
  }

  return { docs, gaps };
}
