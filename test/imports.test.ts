import { describe, expect, it } from 'vitest';
import { probeWith, resolveSpecifier, type ResolveContext } from '../src/collect/imports.js';
import { tsJsPack } from '../src/lang/tsjs.js';
import type { AliasConfig } from '../src/collect/tsconfig.js';

function ctx(overrides: Partial<ResolveContext> = {}): ResolveContext {
  const base: ResolveContext = {
    pack: tsJsPack,
    tracked: new Set([
      'src/index.ts',
      'src/git.ts',
      'src/collect/history.ts',
      'src/collect/index.ts',
      'src/legacy/thing.js',
      'src/ui/Button.tsx',
      'shared/util.ts',
      'packages/ui/src/index.ts',
      'packages/ui/src/button.ts',
      'assets/logo.svg',
    ]),
    aliasConfigs: [],
    workspaces: new Map(),
    declaredDeps: new Set(),
    sourceRoots: [''],
    probe: () => null,
    ...overrides,
  };
  return { ...base, probe: (p: string) => probeWith(p, base.pack, base.tracked) };
}

describe('resolveSpecifier — relative', () => {
  it('resolves an extensionless sibling', () => {
    expect(resolveSpecifier('src/index.ts', './git', ctx())).toEqual({
      kind: 'internal',
      path: 'src/git.ts',
    });
  });

  it('rewrites a .js specifier to the .ts file that actually exists', () => {
    // TypeScript ESM imports './git.js' from a file that is 'git.ts' on disk.
    // Without this, essentially every internal import in a modern TS project
    // would resolve to nothing.
    expect(resolveSpecifier('src/index.ts', './git.js', ctx())).toEqual({
      kind: 'internal',
      path: 'src/git.ts',
    });
  });

  it('prefers a real .js file over rewriting when one exists', () => {
    expect(resolveSpecifier('src/index.ts', './legacy/thing.js', ctx())).toEqual({
      kind: 'internal',
      path: 'src/legacy/thing.js',
    });
  });

  it('falls back to a directory index', () => {
    expect(resolveSpecifier('src/index.ts', './collect', ctx())).toEqual({
      kind: 'internal',
      path: 'src/collect/index.ts',
    });
  });

  it('climbs out of a directory', () => {
    expect(resolveSpecifier('src/collect/history.ts', '../git.js', ctx())).toEqual({
      kind: 'internal',
      path: 'src/git.ts',
    });
  });

  it('resolves a non-source asset by exact path', () => {
    expect(resolveSpecifier('src/index.ts', '../assets/logo.svg', ctx())).toEqual({
      kind: 'internal',
      path: 'assets/logo.svg',
    });
  });

  it('resolves through a bundler query suffix', () => {
    // Vite's `?raw` asks for the file as a string. The file is still the file,
    // and leaving the suffix on made seven real imports in one project look
    // like they pointed at nothing.
    expect(resolveSpecifier('src/index.ts', './git.ts?raw', ctx())).toEqual({
      kind: 'internal',
      path: 'src/git.ts',
    });
    expect(resolveSpecifier('src/index.ts', './collect?url', ctx())).toEqual({
      kind: 'internal',
      path: 'src/collect/index.ts',
    });
  });

  it('reports a missing target rather than inventing an edge', () => {
    expect(resolveSpecifier('src/index.ts', './nope.js', ctx())).toEqual({
      kind: 'unresolved',
      reason: 'target-missing',
    });
  });
});

describe('resolveSpecifier — external', () => {
  it('marks node: builtins', () => {
    expect(resolveSpecifier('src/index.ts', 'node:fs/promises', ctx())).toMatchObject({
      kind: 'external',
      builtin: true,
    });
  });

  it('marks bare builtins', () => {
    expect(resolveSpecifier('src/index.ts', 'path', ctx())).toMatchObject({
      kind: 'external',
      name: 'path',
      builtin: true,
    });
  });

  it('records whether a package is actually declared', () => {
    const declared = ctx({ declaredDeps: new Set(['execa']) });
    expect(resolveSpecifier('src/index.ts', 'execa', declared)).toMatchObject({
      name: 'execa',
      declared: true,
    });
    expect(resolveSpecifier('src/index.ts', 'ghost-pkg', declared)).toMatchObject({
      name: 'ghost-pkg',
      declared: false,
    });
  });

  it('reduces a deep import to its package name', () => {
    expect(resolveSpecifier('src/index.ts', 'lodash/fp/get', ctx())).toMatchObject({
      name: 'lodash',
    });
    expect(resolveSpecifier('src/index.ts', '@scope/pkg/sub', ctx())).toMatchObject({
      name: '@scope/pkg',
    });
  });
});

describe('resolveSpecifier — tsconfig aliases', () => {
  const aliasConfigs: AliasConfig[] = [
    {
      dir: '.',
      path: 'tsconfig.json',
      baseUrl: null,
      paths: { '@shared/*': ['shared/*'], '@root': ['src/index.ts'] },
    },
  ];

  it('applies a wildcard alias', () => {
    expect(resolveSpecifier('src/index.ts', '@shared/util', ctx({ aliasConfigs }))).toEqual({
      kind: 'internal',
      path: 'shared/util.ts',
    });
  });

  it('applies an exact alias', () => {
    expect(resolveSpecifier('src/git.ts', '@root', ctx({ aliasConfigs }))).toEqual({
      kind: 'internal',
      path: 'src/index.ts',
    });
  });

  it('says the alias matched but its target is missing, rather than calling it external', () => {
    // The distinction matters: an alias pointing nowhere is a broken config,
    // while an unmatched specifier is just an npm package.
    expect(resolveSpecifier('src/index.ts', '@shared/ghost', ctx({ aliasConfigs }))).toEqual({
      kind: 'unresolved',
      reason: 'alias-target-missing',
    });
  });

  it('resolves through baseUrl when no alias pattern matches', () => {
    const withBase: AliasConfig[] = [{ dir: '.', path: 'tsconfig.json', baseUrl: '.', paths: {} }];
    expect(resolveSpecifier('src/index.ts', 'shared/util', ctx({ aliasConfigs: withBase }))).toEqual({
      kind: 'internal',
      path: 'shared/util.ts',
    });
  });

  it('lets a declared dependency win over a same-named directory under baseUrl', () => {
    // Without this, a baseUrl of '.' plus a directory called 'shared' would
    // claim an npm package named 'shared' as an internal file.
    const withBase: AliasConfig[] = [{ dir: '.', path: 'tsconfig.json', baseUrl: '.', paths: {} }];
    const c = ctx({ aliasConfigs: withBase, declaredDeps: new Set(['shared']) });
    expect(resolveSpecifier('src/index.ts', 'shared/util', c)).toMatchObject({
      kind: 'external',
      name: 'shared',
    });
  });
});

describe('resolveSpecifier — workspaces', () => {
  const workspaces = new Map([
    ['@demo/ui', { dir: 'packages/ui', entries: ['packages/ui/src/index.ts'] }],
  ]);

  it('resolves a workspace package to its declared entry', () => {
    expect(resolveSpecifier('src/index.ts', '@demo/ui', ctx({ workspaces }))).toEqual({
      kind: 'internal',
      path: 'packages/ui/src/index.ts',
    });
  });

  it('resolves a subpath inside a workspace package', () => {
    expect(resolveSpecifier('src/index.ts', '@demo/ui/src/button', ctx({ workspaces }))).toEqual({
      kind: 'internal',
      path: 'packages/ui/src/button.ts',
    });
  });

  it('reports a workspace subpath that does not exist', () => {
    expect(resolveSpecifier('src/index.ts', '@demo/ui/src/ghost', ctx({ workspaces }))).toEqual({
      kind: 'unresolved',
      reason: 'workspace-subpath-missing',
    });
  });
});

describe('resolveSpecifier — declared unsupported forms', () => {
  it('says subpath imports are unsupported instead of guessing', () => {
    expect(resolveSpecifier('src/index.ts', '#internal/thing', ctx())).toEqual({
      kind: 'unresolved',
      reason: 'subpath-imports-unsupported',
    });
  });

  it('does not attempt absolute specifiers', () => {
    expect(resolveSpecifier('src/index.ts', '/etc/thing', ctx())).toEqual({
      kind: 'unresolved',
      reason: 'absolute-specifier',
    });
  });
});
