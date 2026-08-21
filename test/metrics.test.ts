import { describe, expect, it } from 'vitest';
import {
  computeFileMetrics,
  isHighSignal,
  percentileRank,
  quadrantOf,
  quantileValue,
  rankAmongNonZero,
  selectTopFiles,
} from '../src/reduce/metrics.js';
import type { FileMetrics } from '../src/reduce/types.js';
import type { CollectResult } from '../src/types.js';

describe('percentileRank', () => {
  it('places a value by the share of the population at or below it', () => {
    expect(percentileRank([1, 2, 3, 4, 5], 3)).toBe(0.6);
  });

  it('lets the largest value reach 1', () => {
    // Under a strictly-below definition the maximum tops out at (n-1)/n, so a
    // small repository could never clear the high-water mark at all.
    expect(percentileRank([2], 2)).toBe(1);
    expect(percentileRank([1, 2, 3], 3)).toBe(1);
  });

  it('gives every tied value the same rank', () => {
    expect(percentileRank([4, 4, 4, 9], 4)).toBe(0.75);
  });

  it('handles an empty distribution', () => {
    expect(percentileRank([], 3)).toBe(0);
  });
});

describe('rankAmongNonZero', () => {
  it('pins a file with none of the signal to the bottom', () => {
    expect(rankAmongNonZero([1, 2, 40], 0)).toBe(0);
  });

  it('does not let being imported once look like being depended upon', () => {
    // The distribution that breaks a naive percentile: 90 files with no
    // dependents, 10 with some. Ranked against everything, a fan-in of 1 sits
    // above 90% of files and reads as heavily depended upon. Ranked against
    // the files that have dependents at all, it is correctly unremarkable.
    const nonZero = [1, 1, 1, 1, 1, 2, 2, 2, 10, 10];
    expect(rankAmongNonZero(nonZero, 1)).toBe(0.5);
    expect(rankAmongNonZero(nonZero, 2)).toBe(0.8);
    expect(rankAmongNonZero(nonZero, 10)).toBe(1);
  });
});

describe('quadrantOf', () => {
  it('never lets low churn hide high fan-in', () => {
    // The whole reason the crossing is not a multiplication: a file untouched
    // for years but imported everywhere is foundation, not dead weight.
    expect(quadrantOf(false, true)).toBe('bedrock');
  });

  it('separates the four cases', () => {
    expect(quadrantOf(true, true)).toBe('hot-core');
    expect(quadrantOf(true, false)).toBe('active-edge');
    expect(quadrantOf(false, false)).toBe('periphery');
  });
});

describe('quantileValue', () => {
  it('returns a value that actually occurs', () => {
    expect(quantileValue([1, 1, 2, 3, 8], 0.75)).toBe(3);
    expect(quantileValue([1, 1, 1, 1, 8], 0.75)).toBe(1);
  });

  it('handles an empty population', () => {
    expect(quantileValue([], 0.75)).toBe(0);
  });
});

describe('isHighSignal', () => {
  it('accepts a file well above the quantile value', () => {
    expect(isHighSignal(9, [1, 1, 2, 3, 4, 9, 40], 0.75)).toBe(true);
  });

  it('rejects a file with none of the signal', () => {
    expect(isHighSignal(0, [1, 2, 40], 0.75)).toBe(false);
  });

  it('never calls a single importer load-bearing, however flat the distribution', () => {
    // The failure seen on a real component library: most imported files were
    // imported exactly once, so by rank a single importer sat in the top
    // quartile and every such file was reported as load-bearing foundation.
    const flat = [...Array.from({ length: 40 }, () => 1), 2, 3, 4, 5, 8];
    expect(isHighSignal(1, flat, 0.75)).toBe(false);
    expect(isHighSignal(8, flat, 0.75)).toBe(true);
  });

  it('accepts a file close to the maximum when too few peers exist to rank it', () => {
    // Nine files, three with dependents. A file imported by five of them must
    // not be reported as one that little depends on.
    expect(isHighSignal(5, [1, 5, 7], 0.75)).toBe(true);
  });

  it('does not admit a distant file just because the maximum is small', () => {
    expect(isHighSignal(1, [1, 5, 7], 0.75)).toBe(false);
  });
});

function collected(over: Partial<CollectResult> = {}): CollectResult {
  return {
    schemaVersion: 1,
    collectedAt: '2026-01-01T00:00:00.000Z',
    repo: {
      root: '/r',
      head: 'abc',
      branch: 'main',
      shallow: false,
      dirty: false,
      headDate: '2023-11-14T00:00:00Z',
    },
    files: [
      { path: 'src/types.ts', ext: '.ts', bytes: 100 },
      { path: 'src/hot.ts', ext: '.ts', bytes: 100 },
      { path: 'src/quiet.ts', ext: '.ts', bytes: 100 },
      { path: 'README.md', ext: '.md', bytes: 100 },
    ],
    untrackedDocs: [],
    tooling: { packages: [], pythonPackages: [], workflows: [], unparsed: [] },
    imports: {
      packs: ['ts-js'],
      scannedFiles: 3,
      unclaimedFiles: 1,
      edges: [
        { from: 'src/hot.ts', to: 'src/types.ts', via: './types.js' },
        { from: 'src/quiet.ts', to: 'src/types.ts', via: './types.js' },
        { from: 'src/hot.ts', to: 'src/quiet.ts', via: './quiet.js' },
      ],
      externals: [],
      unresolved: [],
      resolvedRatio: 1,
    },
    commits: [
      {
        sha: 'c1',
        at: 1700000000,
        authorEmail: 'a@x.com',
        subject: 'one',
        files: [{ path: 'src/hot.ts', added: 5, deleted: 1 }],
      },
      {
        sha: 'c2',
        at: 1700100000,
        authorEmail: 'b@x.com',
        subject: 'two',
        files: [
          { path: 'src/hot.ts', added: 3, deleted: 0 },
          { path: 'deleted/gone.ts', added: 1, deleted: 0 },
        ],
      },
      // Both axes need at least two distinct values, or the crossing is
      // withheld — see the degenerate-axis guard.
      {
        sha: 'c3',
        at: 1700200000,
        authorEmail: 'a@x.com',
        subject: 'three',
        files: [{ path: 'src/quiet.ts', added: 1, deleted: 0 }],
      },
    ],
    renames: [],
    gaps: [],
    ...over,
  };
}

describe('computeFileMetrics', () => {
  it('counts churn, lines and distinct authors', () => {
    const { metrics } = computeFileMetrics(collected(), 0.75);
    const hot = metrics.find((m) => m.path === 'src/hot.ts')!;
    expect(hot).toMatchObject({ commits: 2, linesAdded: 8, linesDeleted: 1, authors: 2 });
    expect(hot.firstChangedAt).toBe('2023-11-14');
  });

  it('counts fan-in from resolved edges', () => {
    const { metrics } = computeFileMetrics(collected(), 0.75);
    expect(metrics.find((m) => m.path === 'src/types.ts')!.fanIn).toBe(2);
    expect(metrics.find((m) => m.path === 'src/hot.ts')!.fanOut).toBe(2);
  });

  it('leaves fan-in null where no language pack can measure it', () => {
    // A .md file's fan-in is unknown, not zero. Reporting zero would rank an
    // absent measurement against real ones.
    const readme = computeFileMetrics(collected(), 0.75).metrics.find(
      (m) => m.path === 'README.md',
    )!;
    expect(readme.fanIn).toBeNull();
    expect(readme.quadrant).toBeNull();
  });

  it('puts a never-edited but widely-imported file in bedrock', () => {
    const types = computeFileMetrics(collected(), 0.75).metrics.find(
      (m) => m.path === 'src/types.ts',
    )!;
    expect(types.commits).toBe(0);
    expect(types.quadrant).toBe('bedrock');
  });

  it('drops paths that exist only in history', () => {
    const { metrics, historyOnlyPaths } = computeFileMetrics(collected(), 0.75);
    expect(metrics.some((m) => m.path === 'deleted/gone.ts')).toBe(false);
    expect(historyOnlyPaths).toBe(1);
  });
});

describe('selectTopFiles', () => {
  const make = (path: string, quadrant: FileMetrics['quadrant'], churnPct: number): FileMetrics => ({
    path,
    ext: '.ts',
    bytes: 1,
    commits: Math.round(churnPct * 100),
    linesAdded: 0,
    linesDeleted: 0,
    authors: 1,
    lastChangedAt: null,
    firstChangedAt: null,
    fanIn: quadrant === 'bedrock' ? 40 : 0,
    fanOut: 0,
    churnPct,
    fanInPct: quadrant === 'bedrock' ? 0.99 : 0.1,
    quadrant,
  });

  it('keeps bedrock files even when busy files would fill the budget', () => {
    // The failure this guards against: one global ranking is led by churn,
    // and bedrock — low churn by definition — falls off the end.
    const metrics = [
      ...Array.from({ length: 20 }, (_, i) => make(`edge${i}.ts`, 'active-edge', 0.9)),
      make('foundation.ts', 'bedrock', 0.01),
    ];
    const picked = selectTopFiles(metrics, 6);
    expect(picked.map((m) => m.path)).toContain('foundation.ts');
  });

  it('leads the foundation list with the most depended-upon file', () => {
    // Bedrock has low churn by definition, so letting churn contribute to the
    // ordering pushed the most depended-upon file down the list.
    const heavy = { ...make('seo.ts', 'bedrock', 0.01), fanIn: 8, commits: 1 };
    const lighter = { ...make('meteor.ts', 'bedrock', 0.4), fanIn: 4, commits: 2 };
    const picked = selectTopFiles([lighter, heavy], 10);
    expect(picked[0]!.path).toBe('seo.ts');
  });

  it('leads the active-edge list with the busiest file', () => {
    const busy = { ...make('sidebar.ts', 'active-edge', 0.99), fanIn: 1, commits: 26 };
    const quieter = { ...make('routes.ts', 'active-edge', 0.6), fanIn: 1, commits: 10 };
    expect(selectTopFiles([quieter, busy], 10)[0]!.path).toBe('sidebar.ts');
  });

  it('returns everything when under budget', () => {
    const metrics = [make('a.ts', 'hot-core', 0.9), make('b.ts', 'bedrock', 0.1)];
    expect(selectTopFiles(metrics, 10)).toHaveLength(2);
  });

  it('is stable across runs', () => {
    const metrics = Array.from({ length: 30 }, (_, i) => make(`f${i}.ts`, 'periphery', 0.5));
    expect(selectTopFiles(metrics, 7).map((m) => m.path)).toEqual(
      selectTopFiles(metrics, 7).map((m) => m.path),
    );
  });
});
