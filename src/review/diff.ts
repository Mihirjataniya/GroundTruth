import { git, gitOrNull } from '../git.js';
import type { Gap } from '../types.js';
import type { ChangedFile, ChangeStatus, ReviewCommit, ReviewRange } from './types.js';

const REC = '\x01';
const FIELD = '\x1f';

/** Commits read from the range. A branch longer than this is not a review unit. */
const MAX_COMMITS = 500;

export class BadRangeError extends Error {
  constructor(public readonly range: string, detail: string) {
    super(`Cannot review ${range}: ${detail}`);
    this.name = 'BadRangeError';
  }
}

/**
 * Split `base..head`, `base...head`, or a bare ref meaning "against this".
 *
 * Both dot forms are accepted and mean the same thing here, because the
 * comparison is always made against the merge base — see `ReviewRange.base`.
 */
export function parseRange(spec: string): { baseRef: string; headRef: string } {
  const three = spec.indexOf('...');
  if (three !== -1) {
    return { baseRef: spec.slice(0, three) || 'HEAD', headRef: spec.slice(three + 3) || 'HEAD' };
  }
  const two = spec.indexOf('..');
  if (two !== -1) {
    return { baseRef: spec.slice(0, two) || 'HEAD', headRef: spec.slice(two + 2) || 'HEAD' };
  }
  // A bare ref is the thing to compare against, with the working branch as head.
  return { baseRef: spec, headRef: 'HEAD' };
}

/**
 * The branch a change would be merged into.
 *
 * Read from the remote's own HEAD where the clone records it, since a project
 * whose default branch is not `main` is common enough that guessing would be
 * wrong regularly. The name list is only a fallback for clones that never
 * fetched the symbolic ref.
 */
export async function defaultBaseRef(root: string): Promise<string | null> {
  const symbolic = await gitOrNull(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (symbolic?.trim()) return symbolic.trim().replace(/^refs\/remotes\//, '');

  for (const candidate of ['origin/main', 'origin/master', 'main', 'master']) {
    const exists = await gitOrNull(root, ['rev-parse', '--verify', `${candidate}^{commit}`]);
    if (exists?.trim()) return candidate;
  }
  return null;
}

/** The branch currently checked out, or null when HEAD is detached. */
export async function currentBranch(root: string): Promise<string | null> {
  const name = (await gitOrNull(root, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim();
  return !name || name === 'HEAD' ? null : name;
}

/**
 * Resolve a range to the two commits the review actually spans.
 *
 * The base is the merge base rather than the base ref's tip. A branch open for
 * a week sits behind whatever landed on main meanwhile, and diffing tip to tip
 * would report all of that as though this branch had deleted it.
 */
export async function resolveRange(root: string, spec: string): Promise<ReviewRange> {
  const { baseRef, headRef } = parseRange(spec);

  const head = (await gitOrNull(root, ['rev-parse', '--verify', `${headRef}^{commit}`]))?.trim();
  if (!head) throw new BadRangeError(spec, `'${headRef}' is not a commit in this repository`);

  const baseTip = (await gitOrNull(root, ['rev-parse', '--verify', `${baseRef}^{commit}`]))?.trim();
  if (!baseTip) throw new BadRangeError(spec, `'${baseRef}' is not a commit in this repository`);

  const mergeBase = (await gitOrNull(root, ['merge-base', baseTip, head]))?.trim();
  if (!mergeBase) {
    throw new BadRangeError(
      spec,
      `'${baseRef}' and '${headRef}' share no common ancestor, so there is no range between them`,
    );
  }

  if (mergeBase === head) {
    throw new BadRangeError(
      spec,
      `'${headRef}' is already contained in '${baseRef}' — there is nothing to review`,
    );
  }

  return { base: mergeBase, head, baseRef, headRef };
}

/**
 * The files this range changes.
 *
 * Two passes, because git reports the two halves separately: `--name-status`
 * says what happened to each file, `--numstat` says how much. Neither carries
 * the other's information.
 */
export async function collectDiff(
  root: string,
  range: ReviewRange,
): Promise<{ files: ChangedFile[]; gaps: Gap[] }> {
  const gaps: Gap[] = [];

  const statusRaw = await git(root, [
    'diff',
    '--name-status',
    '-M',
    '-z',
    range.base,
    range.head,
  ]);
  const numstatRaw = await git(root, ['diff', '--numstat', '-M', '-z', range.base, range.head]);

  const counts = parseNumstat(numstatRaw);
  const files = parseNameStatus(statusRaw).map((f) => {
    const c = counts.get(f.path);
    return { ...f, added: c?.added ?? null, deleted: c?.deleted ?? null };
  });

  if (files.length === 0) {
    gaps.push({
      kind: 'empty-range',
      detail: 'The range contains commits but no file changes.',
    });
  }

  const binary = files.filter((f) => f.added === null && f.deleted === null);
  if (binary.length > 0) {
    gaps.push({
      kind: 'binary-changes',
      detail:
        'Binary files changed. Nothing can be said about what changed inside them, and they carry no line counts.',
      count: binary.length,
    });
  }

  return { files, gaps };
}

/** `M\0path\0`, `A\0path\0`, `R100\0old\0new\0`. */
function parseNameStatus(raw: string): Array<Omit<ChangedFile, 'added' | 'deleted'>> {
  const tokens = raw.split('\0').filter((t) => t !== '');
  const files: Array<Omit<ChangedFile, 'added' | 'deleted'>> = [];

  let i = 0;
  while (i < tokens.length) {
    const code = tokens[i++]!;
    const letter = code[0];

    if (letter === 'R' || letter === 'C') {
      const from = tokens[i++];
      const to = tokens[i++];
      if (from === undefined || to === undefined) break;
      files.push({ path: to, status: 'renamed', renamedFrom: from });
      continue;
    }

    const path = tokens[i++];
    if (path === undefined) break;
    files.push({ path, status: statusOf(letter) });
  }

  return files;
}

function statusOf(letter: string | undefined): ChangeStatus {
  if (letter === 'A') return 'added';
  if (letter === 'D') return 'deleted';
  return 'modified';
}

/** `added\tdeleted\tpath\0`, or three tokens when the file was renamed. */
function parseNumstat(raw: string): Map<string, { added: number | null; deleted: number | null }> {
  const out = new Map<string, { added: number | null; deleted: number | null }>();
  const tokens = raw.split('\0').filter((t) => t !== '');

  let i = 0;
  while (i < tokens.length) {
    const parts = tokens[i++]!.split('\t');
    if (parts.length < 3) continue;

    const added = parts[0] === '-' ? null : Number.parseInt(parts[0]!, 10);
    const deleted = parts[1] === '-' ? null : Number.parseInt(parts[1]!, 10);

    let path = parts.slice(2).join('\t');
    if (path === '') {
      // Rename: the two paths follow as separate tokens.
      i++;
      const to = tokens[i++];
      if (to === undefined) break;
      path = to;
    }

    out.set(path, {
      added: Number.isNaN(added as number) ? null : added,
      deleted: Number.isNaN(deleted as number) ? null : deleted,
    });
  }

  return out;
}

/**
 * The commits on the branch.
 *
 * Two-dot, unlike the diff: this asks what the branch added, and the merge base
 * is already the cut-off point.
 */
export async function collectRangeCommits(
  root: string,
  range: ReviewRange,
): Promise<{ commits: ReviewCommit[]; gaps: Gap[] }> {
  const raw = await gitOrNull(root, [
    'log',
    '--no-merges',
    `--format=${REC}%H${FIELD}%ct${FIELD}%ae${FIELD}%s${FIELD}%b`,
    `--max-count=${MAX_COMMITS}`,
    `${range.base}..${range.head}`,
  ]);
  if (raw === null) return { commits: [], gaps: [] };

  const commits: ReviewCommit[] = [];
  for (const record of raw.split(REC).slice(1)) {
    const fields = record.split(FIELD);
    if (fields.length < 4) continue;
    const sha = fields[0]!;
    const at = Number.parseInt(fields[1]!, 10);
    if (!sha || Number.isNaN(at)) continue;
    commits.push({
      sha,
      at,
      authorEmail: fields[2]!,
      subject: fields[3]!,
      body: fields.slice(4).join(FIELD).trim(),
    });
  }

  const gaps: Gap[] =
    commits.length >= MAX_COMMITS
      ? [
          {
            kind: 'range-commits-truncated',
            detail: `Only the most recent ${MAX_COMMITS} commits on the branch were read.`,
            count: MAX_COMMITS,
          },
        ]
      : [];

  return { commits, gaps };
}
