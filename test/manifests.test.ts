import { describe, expect, it } from 'vitest';
import { parsePackageManifest } from '../src/collect/manifests.js';

const tracked = new Set(['src/index.ts', 'src/cli.ts', 'packages/ui/src/main.ts']);
const isTracked = (p: string) => tracked.has(p);

describe('parsePackageManifest', () => {
  it('reads identity, deps and scripts', () => {
    const { manifest } = parsePackageManifest(
      JSON.stringify({
        name: 'demo',
        version: '1.2.3',
        type: 'module',
        packageManager: 'pnpm@9.0.0',
        scripts: { build: 'tsc', test: 'vitest run' },
        dependencies: { execa: '^9', cac: '^6' },
        devDependencies: { typescript: '^5' },
      }),
      'package.json',
      isTracked,
    );
    expect(manifest).toMatchObject({
      name: 'demo',
      version: '1.2.3',
      type: 'module',
      packageManager: 'pnpm@9.0.0',
      scripts: { build: 'tsc', test: 'vitest run' },
      devDependencies: ['typescript'],
    });
    // Sorted so the same manifest always produces byte-identical output.
    expect(manifest!.dependencies).toEqual(['cac', 'execa']);
  });

  it('accepts an entry path without a ./ prefix', () => {
    // `"main": "dist/index.js"` is legal and common. Requiring the prefix made
    // the entry vanish entirely — not even recorded as pointing at unbuilt
    // output, which is the silent failure this tool exists to avoid.
    const { manifest } = parsePackageManifest(
      JSON.stringify({ name: 'srv', main: 'dist/index.js' }),
      'server/package.json',
      isTracked,
    );
    expect(manifest!.entryPoints).toEqual([
      { field: 'main', path: 'server/dist/index.js', tracked: false },
    ]);
  });

  it('marks entry points that point at build output', () => {
    const { manifest } = parsePackageManifest(
      JSON.stringify({ name: 'demo', main: './dist/index.js', types: './src/index.ts' }),
      'package.json',
      isTracked,
    );
    expect(manifest!.entryPoints).toEqual([
      { field: 'main', path: 'dist/index.js', tracked: false },
      { field: 'types', path: 'src/index.ts', tracked: true },
    ]);
  });

  it('walks nested exports conditions', () => {
    const { manifest } = parsePackageManifest(
      JSON.stringify({
        name: 'demo',
        exports: {
          '.': { types: './src/index.ts', default: './dist/index.js' },
          './cli': './src/cli.ts',
        },
      }),
      'package.json',
      isTracked,
    );
    expect(manifest!.entryPoints.map((e) => e.field)).toEqual([
      'exports["."].types',
      'exports["."].default',
      'exports["./cli"]',
    ]);
  });

  it('ignores exports conditions that redirect to a package rather than a file', () => {
    const { manifest } = parsePackageManifest(
      JSON.stringify({ name: 'demo', exports: { '.': { node: 'other-pkg' } } }),
      'package.json',
      isTracked,
    );
    expect(manifest!.entryPoints).toEqual([]);
  });

  it('handles bin in both its string and object forms', () => {
    const asString = parsePackageManifest(
      JSON.stringify({ name: 'demo', bin: './src/cli.ts' }),
      'package.json',
      isTracked,
    ).manifest!;
    expect(asString.entryPoints[0]).toEqual({
      field: 'bin.demo',
      path: 'src/cli.ts',
      tracked: true,
    });

    const asMap = parsePackageManifest(
      JSON.stringify({ name: 'demo', bin: { gt: './src/cli.ts' } }),
      'package.json',
      isTracked,
    ).manifest!;
    expect(asMap.entryPoints[0]!.field).toBe('bin.gt');
  });

  it('resolves entry paths relative to the manifest, not the repo root', () => {
    const { manifest } = parsePackageManifest(
      JSON.stringify({ name: 'ui', main: './src/main.ts' }),
      'packages/ui/package.json',
      isTracked,
    );
    expect(manifest!.entryPoints[0]).toEqual({
      field: 'main',
      path: 'packages/ui/src/main.ts',
      tracked: true,
    });
  });

  it('reads both workspace declaration forms', () => {
    const arrayForm = parsePackageManifest(
      JSON.stringify({ workspaces: ['packages/*'] }),
      'package.json',
      isTracked,
    ).manifest!;
    expect(arrayForm.workspaceGlobs).toEqual(['packages/*']);

    const objectForm = parsePackageManifest(
      JSON.stringify({ workspaces: { packages: ['apps/*'] } }),
      'package.json',
      isTracked,
    ).manifest!;
    expect(objectForm.workspaceGlobs).toEqual(['apps/*']);
  });

  it('reports malformed JSON instead of throwing', () => {
    const { manifest, error } = parsePackageManifest('{ not json', 'package.json', isTracked);
    expect(manifest).toBeNull();
    expect(error).toBeTruthy();
  });
});
