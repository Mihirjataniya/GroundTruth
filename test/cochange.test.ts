import { describe, expect, it } from 'vitest';
import { computeCoChange } from '../src/reduce/cochange.js';
import { deriveCommands } from '../src/reduce/commands.js';
import type { CommitFact } from '../src/types.js';

let counter = 0;
function commit(files: string[]): CommitFact {
  return {
    sha: `c${counter++}`,
    at: 1700000000 + counter,
    authorEmail: 'a@x.com',
    subject: 's',
    files: files.map((path) => ({ path, added: 1, deleted: 0 })),
  };
}

const opts = (over: Partial<Parameters<typeof computeCoChange>[1]> = {}) => ({
  largeCommitThreshold: 50,
  minSupport: 3,
  minScore: 0.3,
  eligible: new Set(['a.ts', 'b.ts', 'c.ts', 'lonely.ts', 'x.ts', 'y.ts']),
  ...over,
});

describe('computeCoChange', () => {
  it('finds files that repeatedly move together', () => {
    const commits = [
      commit(['a.ts', 'b.ts']),
      commit(['a.ts', 'b.ts']),
      commit(['a.ts', 'b.ts']),
      commit(['lonely.ts']),
    ];
    const { clusters } = computeCoChange(commits, opts());
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.files).toEqual(['a.ts', 'b.ts']);
    expect(clusters[0]!.commits).toBe(3);
  });

  it('ignores a pair that has not co-occurred often enough', () => {
    const commits = [commit(['a.ts', 'b.ts']), commit(['a.ts', 'b.ts'])];
    expect(computeCoChange(commits, opts()).clusters).toEqual([]);
  });

  it('scores by overlap, so a busy file does not couple to everything', () => {
    // a.ts changes constantly on its own. Raw co-occurrence counts would tie it
    // to b.ts simply because a.ts is in every commit; overlap does not.
    const commits = [
      ...Array.from({ length: 40 }, () => commit(['a.ts'])),
      commit(['a.ts', 'b.ts']),
      commit(['a.ts', 'b.ts']),
      commit(['a.ts', 'b.ts']),
      ...Array.from({ length: 3 }, () => commit(['x.ts', 'y.ts'])),
    ];
    const { clusters } = computeCoChange(commits, opts());
    expect(clusters.map((c) => c.files)).toEqual([['x.ts', 'y.ts']]);
  });

  it('excludes sweeping commits and says so', () => {
    const commits = [
      commit(['a.ts', 'b.ts', 'c.ts']),
      commit(['a.ts', 'b.ts', 'c.ts']),
      commit(['a.ts', 'b.ts', 'c.ts']),
    ];
    const { clusters, gaps } = computeCoChange(commits, opts({ largeCommitThreshold: 2 }));
    expect(clusters).toEqual([]);
    expect(gaps.map((g) => g.kind)).toContain('cochange-large-commits-skipped');
  });

  it('ignores files that no longer exist', () => {
    const commits = [
      commit(['a.ts', 'ghost.ts']),
      commit(['a.ts', 'ghost.ts']),
      commit(['a.ts', 'ghost.ts']),
    ];
    expect(computeCoChange(commits, opts()).clusters).toEqual([]);
  });

  it('joins a chain of coupled files into one cluster', () => {
    const commits = [
      ...Array.from({ length: 3 }, () => commit(['a.ts', 'b.ts'])),
      ...Array.from({ length: 3 }, () => commit(['b.ts', 'c.ts'])),
    ];
    const { clusters } = computeCoChange(commits, opts());
    expect(clusters[0]!.files).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });
});

describe('deriveCommands', () => {
  const tooling = (over: Record<string, unknown> = {}) => ({
    packages: [
      {
        path: 'package.json',
        name: 'demo',
        version: '1.0.0',
        private: false,
        type: 'module' as const,
        packageManager: 'pnpm@9.0.0',
        engines: {},
        scripts: { build: 'tsc', test: 'vitest run', 'compile:prod': 'tsc -p x' },
        dependencies: [],
        devDependencies: [],
        peerDependencies: [],
        optionalDependencies: [],
        workspaceGlobs: [],
        entryPoints: [],
      },
    ],
    workflows: [],
    unparsed: [],
    ...over,
  });

  it('uses the declared package manager to build the command', () => {
    const commands = deriveCommands(tooling());
    expect(commands.find((c) => c.kind === 'test')!.command).toBe('pnpm test');
  });

  it('does not guess which unconventionally named script is the build', () => {
    // Deciding `compile:prod` is "the build" is a judgement, and judgements
    // belong to the stage that reasons, not the one that reports.
    const commands = deriveCommands(tooling());
    expect(commands.some((c) => c.command.includes('compile:prod'))).toBe(false);
  });

  it('carries evidence for every command', () => {
    for (const c of deriveCommands(tooling())) expect(c.evidence).toBeTruthy();
  });

  it('splits multi-line CI steps into separate commands', () => {
    const commands = deriveCommands(
      tooling({
        workflows: [
          {
            path: '.github/workflows/ci.yml',
            name: 'CI',
            triggers: ['push'],
            jobs: [
              {
                id: 'test',
                name: null,
                runsOn: 'ubuntu-latest',
                steps: [{ name: null, uses: null, run: 'pnpm install\npnpm test' }],
              },
            ],
          },
        ],
      }),
    );
    const ci = commands.filter((c) => c.kind === 'ci').map((c) => c.command);
    expect(ci).toEqual(['pnpm install', 'pnpm test']);
  });
});
