import { stat } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../git.js';
import type { FileFact, Gap } from '../types.js';

/** How many stat() calls to keep in flight. Enough to saturate IO, not enough to exhaust handles. */
const STAT_CONCURRENCY = 64;

/**
 * Tracked files at HEAD.
 *
 * `git ls-files` rather than a filesystem walk: .gitignore compliance,
 * submodule and worktree handling, and tracked-only semantics all come free,
 * and there is no risk of wandering into node_modules on a big repo.
 */
export async function collectFiles(root: string): Promise<{ files: FileFact[]; gaps: Gap[] }> {
  const raw = await git(root, ['ls-files', '-z']);
  const paths = raw.split('\0').filter((p) => p !== '');
  const gaps: Gap[] = [];

  const files: FileFact[] = new Array(paths.length);
  let unstattable = 0;

  let cursor = 0;
  const worker = async () => {
    while (cursor < paths.length) {
      const index = cursor++;
      const p = paths[index]!;
      let bytes: number | null = null;
      try {
        bytes = (await stat(path.join(root, p))).size;
      } catch {
        // Tracked but absent from disk: sparse checkout, a broken symlink, or
        // an unpopulated submodule. Recorded, not guessed at.
        unstattable++;
      }
      files[index] = { path: p, ext: path.extname(p).toLowerCase(), bytes };
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(STAT_CONCURRENCY, paths.length) }, () => worker()),
  );

  if (unstattable > 0) {
    gaps.push({
      kind: 'unstattable-files',
      detail:
        'Files are tracked by git but could not be read from disk (sparse checkout, unpopulated submodule, or broken symlink). Their sizes are null.',
      count: unstattable,
    });
  }

  return { files, gaps };
}
