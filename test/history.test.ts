import { describe, expect, it } from 'vitest';
import { parseGitLog } from '../src/collect/history.js';

const REC = '\x01';
const F = '\x1f';

/**
 * Builds output in the exact shape `git log --numstat -z --format=...` emits.
 * The NUL-separated three-token rename form is the part worth pinning down —
 * it is easy to mis-parse as a file literally named "".
 */
function fixture(): string {
  return (
    `${REC}aaa111${F}1700000000${F}alice@example.com${F}move helper\n` +
    `1\t1\t\0src/old.ts\0src/new.ts\0` +
    `2\t0\tsrc/util.ts\0` +
    `${REC}bbb222${F}1600000000${F}bob@example.com${F}edit helper\n` +
    `5\t2\tsrc/old.ts\0` +
    `${REC}ccc333${F}1500000000${F}alice@example.com${F}add logo\n` +
    `-\t-\tassets/logo.png\0`
  );
}

describe('parseGitLog', () => {
  it('reads commit headers', () => {
    const { commits } = parseGitLog(fixture());
    expect(commits).toHaveLength(3);
    expect(commits[0]).toMatchObject({
      sha: 'aaa111',
      at: 1700000000,
      authorEmail: 'alice@example.com',
      subject: 'move helper',
    });
  });

  it('parses a rename into one change with both paths', () => {
    const { commits, renames } = parseGitLog(fixture());
    expect(commits[0]!.files[0]).toEqual({
      path: 'src/new.ts',
      added: 1,
      deleted: 1,
      renamedFrom: 'src/old.ts',
    });
    expect(renames).toEqual([{ from: 'src/old.ts', to: 'src/new.ts', sha: 'aaa111' }]);
  });

  it('does not let the rename swallow the next file in the commit', () => {
    const { commits } = parseGitLog(fixture());
    expect(commits[0]!.files).toHaveLength(2);
    expect(commits[0]!.files[1]).toEqual({ path: 'src/util.ts', added: 2, deleted: 0 });
  });

  it('folds pre-rename history onto the path as of HEAD', () => {
    const { commits } = parseGitLog(fixture());
    // The older commit touched src/old.ts; that history belongs to src/new.ts,
    // otherwise the file looks half as old and half as busy as it really is.
    expect(commits[1]!.files[0]!.path).toBe('src/new.ts');
  });

  it('reports binary changes as null rather than zero', () => {
    const { commits } = parseGitLog(fixture());
    expect(commits[2]!.files[0]).toEqual({ path: 'assets/logo.png', added: null, deleted: null });
  });

  it('returns nothing for empty output', () => {
    expect(parseGitLog('')).toEqual({
      commits: [],
      renames: [],
      changeCount: 0,
      truncated: false,
    });
  });

  it('counts every file-change, not every commit', () => {
    const { changeCount, truncated } = parseGitLog(fixture());
    expect(changeCount).toBe(4); // 2 + 1 + 1 across three commits
    expect(truncated).toBe(false);
  });
});

describe('parseGitLog file-change budget', () => {
  it('stops once the budget is spent and says so', () => {
    const { commits, changeCount, truncated } = parseGitLog(fixture(), { maxFileChanges: 2 });
    expect(commits).toHaveLength(1);
    expect(changeCount).toBe(2);
    expect(truncated).toBe(true);
  });

  it('never splits a commit in half', () => {
    // Budget of 1 lands mid-way through a 2-file commit. Keeping the whole
    // commit is the honest choice: a partial one would understate that
    // commit's co-change footprint without any record that it did.
    const { commits, changeCount } = parseGitLog(fixture(), { maxFileChanges: 1 });
    expect(commits).toHaveLength(1);
    expect(commits[0]!.files).toHaveLength(2);
    expect(changeCount).toBe(2);
  });

  it('does not report truncation when the budget is hit on the last commit', () => {
    const { truncated } = parseGitLog(fixture(), { maxFileChanges: 4 });
    expect(truncated).toBe(false);
  });
});
