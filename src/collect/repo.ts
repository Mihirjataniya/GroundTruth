import { git, gitOrNull, repoRoot } from '../git.js';
import type { Gap, RepoMeta } from '../types.js';

/**
 * Read `git status --porcelain`, ignoring paths the caller owns.
 *
 * Porcelain v1 lines are two status characters, a space, then the path; a
 * rename is `old -> new`, of which the new path is the one that matters.
 */
function isDirty(status: string, ignore: string[]): boolean {
  for (const line of status.split('\n')) {
    if (line.trim() === '') continue;
    const raw = line.slice(3).trim();
    const arrow = raw.lastIndexOf(' -> ');
    const p = (arrow === -1 ? raw : raw.slice(arrow + 4)).replace(/^"|"$/g, '');
    const ignored = ignore.some((i) => p === i || p.startsWith(i.endsWith('/') ? i : `${i}/`));
    if (!ignored) return true;
  }
  return false;
}

/**
 * Identity and trustworthiness of the checkout itself.
 *
 * `shallow` and `dirty` are collected because they bound how much the rest of
 * the output can be believed: a shallow clone truncates every history-derived
 * signal, and a dirty tree means the HEAD stamp does not describe what is
 * actually on disk.
 */
export async function collectRepoMeta(
  dir: string,
  ignoreDirtyPaths: string[] = [],
): Promise<{ meta: RepoMeta; gaps: Gap[] }> {
  const root = await repoRoot(dir);
  const gaps: Gap[] = [];

  const head = (await gitOrNull(root, ['rev-parse', 'HEAD']))?.trim() ?? '';
  if (!head) {
    gaps.push({
      kind: 'no-commits',
      detail: 'HEAD does not resolve — repository has no commits. All history-derived signals are unavailable.',
    });
  }

  const abbrev = (await gitOrNull(root, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() ?? '';
  const branch = abbrev === 'HEAD' || abbrev === '' ? null : abbrev;

  const shallow = (await git(root, ['rev-parse', '--is-shallow-repository'])).trim() === 'true';
  if (shallow) {
    gaps.push({
      kind: 'shallow-clone',
      detail:
        'Repository is a shallow clone. Churn, co-change and file age are computed from truncated history and understate real activity.',
    });
  }

  const status = (await gitOrNull(root, ['status', '--porcelain'])) ?? '';
  const dirty = isDirty(status, ignoreDirtyPaths);
  if (dirty) {
    gaps.push({
      kind: 'dirty-worktree',
      detail: `Working tree has uncommitted changes. Output is stamped with ${head.slice(0, 7)} but files on disk may differ.`,
    });
  }

  const headDate = head
    ? ((await gitOrNull(root, ['log', '-1', '--format=%cI', head]))?.trim() || null)
    : null;

  return { meta: { root, head, branch, shallow, dirty, headDate }, gaps };
}
