import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  check,
  expandPresets,
  readConfig,
  resolveTargets,
  sync,
  targetPaths,
  UnknownPresetError,
  DEFAULT_TARGETS,
  PRESETS,
  PRESET_NAMES,
} from '../src/write/index.js';
import type { ReducedRepo } from '../src/reduce/types.js';

const roots: string[] = [];
function scratchRepo(files: Record<string, string> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), 'gt-targets-'));
  roots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return root;
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function reduced(head: string): ReducedRepo {
  return {
    schemaVersion: 1,
    stamp: { head, branch: 'main', dirty: false, headDate: '2026-01-01T00:00:00Z', toolVersion: '0.0.1' },
    overview: {
      name: 'scratch',
      version: null,
      packages: [],
      trackedFiles: 1,
      commitsAnalysed: 1,
      firstCommitAt: '2026-01-01',
      lastCommitAt: '2026-01-01',
      languages: [],
      quadrantCounts: { 'hot-core': 0, bedrock: 0, 'active-edge': 0, periphery: 0 },
    },
    commands: [],
    modules: [],
    moduleEdges: [],
    docs: [],
    entryPoints: [],
    files: [],
    coChange: [],
    externals: [],
    gaps: [],
  };
}

describe('resolveTargets', () => {
  it('falls back to the defaults when nothing is configured', () => {
    const root = scratchRepo();
    expect(targetPaths(resolveTargets({ root }))).toEqual(DEFAULT_TARGETS);
  });

  it('reads targets from .groundtruth.json', () => {
    // The regression this exists for: the CLI gave --targets a default value,
    // so opts.targets was always set and the config file was never consulted.
    // Pointing groundtruth at another tool was documented and did nothing.
    const root = scratchRepo({ '.groundtruth.json': JSON.stringify({ targets: ['docs/AI.md'] }) });
    expect(targetPaths(resolveTargets({ root }))).toEqual(['docs/AI.md']);
  });

  it('reads presets from .groundtruth.json', () => {
    const root = scratchRepo({ '.groundtruth.json': JSON.stringify({ presets: ['copilot'] }) });
    expect(targetPaths(resolveTargets({ root }))).toEqual(['.github/copilot-instructions.md']);
  });

  it('prefers an explicit flag over a preset, and a preset over the config file', () => {
    const root = scratchRepo({ '.groundtruth.json': JSON.stringify({ targets: ['docs/AI.md'] }) });
    expect(targetPaths(resolveTargets({ root, preset: 'copilot' }))).toEqual([
      '.github/copilot-instructions.md',
    ]);
    expect(targetPaths(resolveTargets({ root, preset: 'copilot', explicit: 'X.md' }))).toEqual([
      'X.md',
    ]);
  });

  it('accepts comma-separated lists', () => {
    const root = scratchRepo();
    expect(targetPaths(resolveTargets({ root, explicit: 'A.md, B.md' }))).toEqual(['A.md', 'B.md']);
    expect(targetPaths(resolveTargets({ root, preset: 'claude,copilot' }))).toEqual([
      'CLAUDE.md',
      '.github/copilot-instructions.md',
    ]);
  });

  it('deduplicates targets two presets share', () => {
    const root = scratchRepo();
    expect(targetPaths(resolveTargets({ root, preset: 'codex,agents' }))).toEqual(['AGENTS.md']);
  });

  it('ignores a malformed config rather than crashing', () => {
    const root = scratchRepo({ '.groundtruth.json': '{ not json' });
    expect(readConfig(root)).toEqual({});
    expect(targetPaths(resolveTargets({ root }))).toEqual(DEFAULT_TARGETS);
  });
});

describe('presets', () => {
  it('refuses an unknown name instead of falling back to the default', () => {
    // Writing to CLAUDE.md after a typo would look like it worked, and leave
    // the block in a file the user's agent never reads.
    expect(() => expandPresets(['cursour'])).toThrow(UnknownPresetError);
    expect(() => expandPresets(['cursour'])).toThrow(/Known presets/);
  });

  it('covers the agents whose rules files are not AGENTS.md', () => {
    expect(PRESET_NAMES).toEqual(expect.arrayContaining(['codex', 'cursor', 'copilot', 'windsurf']));
  });

  it('carries frontmatter for the agents that need it to load the file at all', () => {
    expect(PRESETS.cursor![0]!.header).toContain('alwaysApply: true');
    expect(PRESETS.windsurf![0]!.header).toContain('trigger: always_on');
    expect(PRESETS.codex![0]!.header).toBeUndefined();
  });
});

describe('sync with a preset', () => {
  it('writes the frontmatter when it creates the file', () => {
    const root = scratchRepo();
    const result = sync(root, reduced('a'.repeat(40)), {
      targets: PRESETS.cursor!,
      skipOrientation: true,
    });

    const written = result.written.find((f) => f.path === '.cursor/rules/groundtruth.mdc');
    expect(written?.outcome).toBe('created');
    const content = readFileSync(path.join(root, '.cursor/rules/groundtruth.mdc'), 'utf8');
    expect(content.startsWith('---\ndescription:')).toBe(true);
    expect(content).toContain('groundtruth:begin');
  });

  it('never adds frontmatter to a file that already exists', () => {
    // The top of an existing file belongs to whoever wrote it.
    const root = scratchRepo({ '.cursor/rules/groundtruth.mdc': '# my own notes\n' });
    sync(root, reduced('a'.repeat(40)), { targets: PRESETS.cursor!, skipOrientation: true });

    const content = readFileSync(path.join(root, '.cursor/rules/groundtruth.mdc'), 'utf8');
    expect(content.startsWith('# my own notes')).toBe(true);
    expect(content).not.toContain('alwaysApply');
  });

  it('accepts plain strings as targets', () => {
    const root = scratchRepo();
    const result = sync(root, reduced('a'.repeat(40)), {
      targets: ['NOTES.md'],
      skipOrientation: true,
    });
    expect(result.written.map((f) => f.path)).toContain('NOTES.md');
  });
});

describe('check with configured targets', () => {
  const stamped = 'a'.repeat(40);
  const current = 'b'.repeat(40);

  function repoWithData(extra: Record<string, string> = {}): string {
    return scratchRepo({
      '.groundtruth/repo.json': JSON.stringify({ stamp: { head: stamped } }),
      ...extra,
    });
  }

  it('does not count its own configured output as source drift', async () => {
    // The regression: check defaulted to CLAUDE.md/AGENTS.md, so a project
    // pointed at Cursor had its own generated block counted as a source change
    // and reported stale from the moment that block was committed.
    const root = repoWithData({
      '.groundtruth.json': JSON.stringify({ presets: ['cursor'] }),
    });

    const result = await check(root, current, false, async () => [
      '.cursor/rules/groundtruth.mdc',
    ]);

    expect(result.reason).toBe('current');
  });

  it('still reports stale when real source moved', async () => {
    const root = repoWithData({
      '.groundtruth.json': JSON.stringify({ presets: ['cursor'] }),
    });

    const result = await check(root, current, false, async () => [
      '.cursor/rules/groundtruth.mdc',
      'src/app.ts',
    ]);

    expect(result.reason).toBe('stale');
    expect(result.detail).toContain('src/app.ts');
  });

  it('honours targets passed explicitly by the caller', async () => {
    const root = repoWithData();
    const result = await check(root, current, false, async () => ['docs/AI.md'], ['docs/AI.md']);
    expect(result.reason).toBe('current');
  });
});
