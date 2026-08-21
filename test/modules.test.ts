import { describe, expect, it } from 'vitest';
import { computeModules, moduleOf } from '../src/reduce/modules.js';
import { computeFileMetrics } from '../src/reduce/metrics.js';
import type { CollectResult, CommitFact, ImportEdge } from '../src/types.js';

function collected(opts: {
  files: string[];
  edges?: Array<[string, string]>;
  commits?: CommitFact[];
}): CollectResult {
  const edges: ImportEdge[] = (opts.edges ?? []).map(([from, to]) => ({ from, to, via: to }));
  return {
    schemaVersion: 2,
    collectedAt: '2026-01-01T00:00:00Z',
    repo: {
      root: '/repo',
      head: 'a'.repeat(40),
      branch: 'main',
      shallow: false,
      dirty: false,
      headDate: '2026-01-01T00:00:00Z',
    },
    files: opts.files.map((p) => ({
      path: p,
      ext: p.includes('.') ? `.${p.split('.').pop()}` : '',
      bytes: 100,
    })),
    untrackedDocs: [],
    tooling: { packages: [], pythonPackages: [], workflows: [], unparsed: [] },
    imports: {
      packs: ['ts-js'],
      scannedFiles: opts.files.length,
      unclaimedFiles: 0,
      edges,
      externals: [],
      unresolved: [],
      resolvedRatio: 1,
    },
    commits: opts.commits ?? [],
    renames: [],
    gaps: [],
  };
}

function commit(sha: string, at: number, email: string, paths: string[]): CommitFact {
  return {
    sha,
    at,
    authorEmail: email,
    subject: sha,
    files: paths.map((p) => ({ path: p, added: 1, deleted: 0 })),
  };
}

function run(c: CollectResult) {
  const { metrics } = computeFileMetrics(c, 0.75);
  return computeModules(c, metrics);
}

describe('moduleOf', () => {
  it('is the directory holding the file', () => {
    expect(moduleOf('app/api/routes.ts')).toBe('app/api');
  });

  it('puts a root-level file in the root module', () => {
    expect(moduleOf('index.ts')).toBe('');
  });
});

describe('computeModules — edges', () => {
  const base = {
    files: [
      'app/api/routes.ts',
      'app/api/deps.ts',
      'app/models.ts',
      'app/services/billing.ts',
    ],
  };

  it('replaces both ends of an edge with their directory', () => {
    const { edges } = run(
      collected({ ...base, edges: [['app/api/routes.ts', 'app/models.ts']] }),
    );
    expect(edges).toEqual([{ from: 'app/api', to: 'app', files: 1 }]);
  });

  it('drops edges inside a single directory', () => {
    // A file importing its neighbour says nothing about how the project fits
    // together, and those edges outnumber the ones that do.
    const { edges } = run(
      collected({ ...base, edges: [['app/api/routes.ts', 'app/api/deps.ts']] }),
    );
    expect(edges).toEqual([]);
  });

  it('counts distinct source files, not distinct imports', () => {
    // One file importing six things from the same module must not outweigh a
    // dependency that six separate files genuinely have.
    const { edges } = run(
      collected({
        files: [...base.files, 'app/api/extra.ts'],
        edges: [
          ['app/api/routes.ts', 'app/models.ts'],
          ['app/api/deps.ts', 'app/models.ts'],
        ],
      }),
    );
    expect(edges[0]).toMatchObject({ from: 'app/api', to: 'app', files: 2 });
  });

  it('collapses many file edges into one module edge', () => {
    const { edges } = run(
      collected({
        ...base,
        edges: [
          ['app/api/routes.ts', 'app/models.ts'],
          ['app/api/routes.ts', 'app/models.ts'],
          ['app/services/billing.ts', 'app/models.ts'],
        ],
      }),
    );
    expect(edges).toHaveLength(2);
    expect(edges.map((e) => e.from).sort()).toEqual(['app/api', 'app/services']);
  });

  it('orders by how many files carry the dependency', () => {
    const { edges } = run(
      collected({
        files: ['a/one.ts', 'a/two.ts', 'b/x.ts', 'c/y.ts'],
        edges: [
          ['a/one.ts', 'b/x.ts'],
          ['a/two.ts', 'b/x.ts'],
          ['c/y.ts', 'b/x.ts'],
        ],
      }),
    );
    expect(edges[0]).toMatchObject({ from: 'a', files: 2 });
  });
});

describe('computeModules — aggregates', () => {
  it('counts a commit touching several files in one module once', () => {
    // Summing each file's commits would report a module as three times as busy
    // as it is, purely for being made of several files.
    const c = collected({
      files: ['app/a.ts', 'app/b.ts', 'app/c.ts'],
      commits: [commit('s1', 1000, 'x@y.z', ['app/a.ts', 'app/b.ts', 'app/c.ts'])],
    });
    const { modules } = run(c);
    expect(modules.find((m) => m.path === 'app')?.commits).toBe(1);
  });

  it('counts a commit spanning two modules once for each', () => {
    const c = collected({
      files: ['app/a.ts', 'lib/b.ts'],
      commits: [commit('s1', 1000, 'x@y.z', ['app/a.ts', 'lib/b.ts'])],
    });
    const { modules } = run(c);
    expect(modules.find((m) => m.path === 'app')?.commits).toBe(1);
    expect(modules.find((m) => m.path === 'lib')?.commits).toBe(1);
  });

  it('counts distinct authors across the module', () => {
    const c = collected({
      files: ['app/a.ts', 'app/b.ts'],
      commits: [
        commit('s1', 1000, 'one@x.z', ['app/a.ts']),
        commit('s2', 2000, 'two@x.z', ['app/b.ts']),
        commit('s3', 3000, 'one@x.z', ['app/a.ts']),
      ],
    });
    const { modules } = run(c);
    const app = modules.find((m) => m.path === 'app');
    expect(app?.authors).toBe(2);
    expect(app?.commits).toBe(3);
  });

  it('counts only files directly inside, never a subdirectory', () => {
    // `app` and `app/api` are two modules with a real dependency between them;
    // merging them would hide exactly the edge worth seeing.
    const { modules } = run(
      collected({ files: ['app/main.ts', 'app/api/routes.ts', 'app/api/deps.ts'] }),
    );
    expect(modules.find((m) => m.path === 'app')?.files).toBe(1);
    expect(modules.find((m) => m.path === 'app/api')?.files).toBe(2);
  });

  it('separates source files from the rest', () => {
    const { modules } = run(collected({ files: ['docs/a.md', 'docs/b.md', 'docs/gen.ts'] }));
    const docs = modules.find((m) => m.path === 'docs');
    expect(docs).toMatchObject({ files: 3, sourceFiles: 1 });
  });

  it('names its most significant members', () => {
    const { modules } = run(
      collected({
        files: ['app/a.ts', 'app/b.ts', 'lib/c.ts'],
        edges: [['lib/c.ts', 'app/a.ts']],
      }),
    );
    expect(modules.find((m) => m.path === 'app')?.topFiles).toContain('app/a.ts');
  });

  it('ranks the most depended-upon module first', () => {
    const { modules } = run(
      collected({
        files: ['core/x.ts', 'a/one.ts', 'b/two.ts'],
        edges: [
          ['a/one.ts', 'core/x.ts'],
          ['b/two.ts', 'core/x.ts'],
        ],
      }),
    );
    expect(modules[0]?.path).toBe('core');
    expect(modules[0]?.importedBy).toBe(2);
  });

  it('records imports and importedBy from opposite ends of the same edge', () => {
    const { modules } = run(
      collected({ files: ['a/one.ts', 'b/two.ts'], edges: [['a/one.ts', 'b/two.ts']] }),
    );
    expect(modules.find((m) => m.path === 'a')).toMatchObject({ imports: 1, importedBy: 0 });
    expect(modules.find((m) => m.path === 'b')).toMatchObject({ imports: 0, importedBy: 1 });
  });
});

describe('computeModules — honesty', () => {
  it('states that a directory is a convention, not a verified unit', () => {
    const { gaps } = run(
      collected({ files: ['a/one.ts', 'b/two.ts'], edges: [['a/one.ts', 'b/two.ts']] }),
    );
    expect(gaps.map((g) => g.kind)).toContain('modules-are-directories');
  });

  it('claims nothing about grouping when there are no edges to report', () => {
    const { gaps } = run(collected({ files: ['a/one.ts'] }));
    expect(gaps).toEqual([]);
  });

  it('survives a repository with no imports at all', () => {
    const { modules, edges } = run(collected({ files: ['README.md', 'notes.txt'] }));
    expect(edges).toEqual([]);
    expect(modules.find((m) => m.path === '')?.files).toBe(2);
  });
});
