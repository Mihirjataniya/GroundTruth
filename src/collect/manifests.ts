import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { EntryPointFact, Gap, PackageManifestFact } from '../types.js';

/**
 * Ceiling on manifests read from disk. A large monorepo can carry thousands;
 * reading every one is bounded work but not free, and the ones past this point
 * add little. Hitting it records a gap.
 */
const MAX_PACKAGES = 500;

/** Manifests and CI configs this version detects but cannot parse. */
const UNPARSED_MANIFESTS = [
  'pyproject.toml',
  'setup.py',
  'requirements.txt',
  'Pipfile',
  'go.mod',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'Gemfile',
  'composer.json',
  'CMakeLists.txt',
  'Makefile',
];

/** Fields whose string value names a file the package points at. */
const SIMPLE_ENTRY_FIELDS = ['main', 'module', 'types', 'typings', 'browser'] as const;

export interface PackageParseResult {
  manifest: PackageManifestFact | null;
  /** Set when the file could not be parsed at all. */
  error: string | null;
}

/**
 * Parse one package.json into facts.
 *
 * Pure, so the awkward parts — nested `exports` conditions, `bin` in both its
 * string and object forms — are testable without a repository on disk.
 *
 * `isTracked` decides whether a declared entry actually exists in the
 * repository. An entry pointing at `dist/` is normal and not an error, but it
 * is a materially different thing from one pointing at source, so the
 * distinction is recorded rather than smoothed over.
 */
export function parsePackageManifest(
  raw: string,
  manifestPath: string,
  isTracked: (p: string) => boolean,
): PackageParseResult {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    return { manifest: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    return { manifest: null, error: 'package.json is not a JSON object' };
  }

  const dir = path.posix.dirname(manifestPath.replace(/\\/g, '/'));
  const name = str(json.name);

  const entryPoints: EntryPointFact[] = [];
  /**
   * `alwaysPath` distinguishes fields that can only ever name a file from
   * `exports` conditions, which may instead redirect to another package.
   *
   * `main`, `module`, `types` and `bin` are always paths, and npm does not
   * require the `./` prefix — `"main": "dist/index.js"` is both legal and
   * common. Demanding the prefix everywhere silently dropped those entries,
   * so a package's entry point vanished without even being recorded as a gap.
   */
  const addEntry = (field: string, spec: unknown, alwaysPath: boolean) => {
    const value = str(spec);
    if (value === null) return;
    if (!alwaysPath && !looksLikePath(value)) return;
    const resolved = resolveFrom(dir, value);
    entryPoints.push({ field, path: resolved, tracked: isTracked(resolved) });
  };

  for (const field of SIMPLE_ENTRY_FIELDS) addEntry(field, json[field], true);

  // `bin` is either a single path (named after the package) or a map of
  // command name to path.
  if (typeof json.bin === 'string') {
    addEntry(`bin.${name ?? (path.posix.basename(dir) || 'default')}`, json.bin, true);
  } else if (isRecord(json.bin)) {
    for (const [cmd, spec] of Object.entries(json.bin)) addEntry(`bin.${cmd}`, spec, true);
  }

  // `exports` nests arbitrarily deep: subpaths, then condition names, and
  // either level may hold a bare string.
  walkExports(json.exports, 'exports', (field, spec) => addEntry(field, spec, false));

  const manifest: PackageManifestFact = {
    path: manifestPath.replace(/\\/g, '/'),
    name,
    version: str(json.version),
    private: json.private === true,
    type: json.type === 'module' || json.type === 'commonjs' ? json.type : null,
    packageManager: str(json.packageManager),
    engines: strRecord(json.engines),
    scripts: strRecord(json.scripts),
    dependencies: depNames(json.dependencies),
    devDependencies: depNames(json.devDependencies),
    peerDependencies: depNames(json.peerDependencies),
    optionalDependencies: depNames(json.optionalDependencies),
    workspaceGlobs: workspaceGlobs(json.workspaces),
    entryPoints,
  };

  return { manifest, error: null };
}

/**
 * Read every tracked package.json, plus note manifests from ecosystems this
 * version does not parse.
 */
export async function collectPackages(
  root: string,
  trackedPaths: string[],
): Promise<{ packages: PackageManifestFact[]; unparsed: string[]; gaps: Gap[] }> {
  const tracked = new Set(trackedPaths);
  const isTracked = (p: string) => tracked.has(p);
  const gaps: Gap[] = [];

  // Vendored dependency trees would otherwise flood the list with manifests
  // that describe someone else's project.
  const manifestPaths = trackedPaths.filter(
    (p) => path.posix.basename(p) === 'package.json' && !p.includes('node_modules/'),
  );

  const capped = manifestPaths.slice(0, MAX_PACKAGES);
  if (manifestPaths.length > capped.length) {
    gaps.push({
      kind: 'packages-truncated',
      detail: `Repository contains ${manifestPaths.length} package.json files; only the first ${MAX_PACKAGES} were read.`,
      count: manifestPaths.length - capped.length,
    });
  }

  const packages: PackageManifestFact[] = [];
  const unreadable: string[] = [];

  for (const p of capped) {
    let raw: string;
    try {
      raw = await readFile(path.join(root, p), 'utf8');
    } catch {
      unreadable.push(p);
      continue;
    }
    const { manifest, error } = parsePackageManifest(raw, p, isTracked);
    if (manifest) packages.push(manifest);
    else unreadable.push(`${p} (${error})`);
  }

  if (unreadable.length) {
    gaps.push({
      kind: 'manifest-unreadable',
      detail: `Could not read or parse: ${unreadable.slice(0, 5).join(', ')}${unreadable.length > 5 ? ', …' : ''}`,
      count: unreadable.length,
    });
  }

  const unparsed = trackedPaths.filter(
    (p) => !p.includes('node_modules/') && UNPARSED_MANIFESTS.includes(path.posix.basename(p)),
  );
  if (unparsed.length) {
    gaps.push({
      kind: 'manifest-unsupported',
      detail: `Manifests from ecosystems this version does not parse were found (${[...new Set(unparsed.map((p) => path.posix.basename(p)))].join(', ')}). Their dependencies, scripts and entry points are not reflected in the output.`,
      count: unparsed.length,
    });
  }

  const untrackedEntries = packages.flatMap((m) => m.entryPoints.filter((e) => !e.tracked));
  if (untrackedEntries.length) {
    gaps.push({
      kind: 'entry-points-unbuilt',
      detail: `Declared entry points that are not tracked files, so they point at build output rather than source: ${untrackedEntries
        .slice(0, 5)
        .map((e) => e.path)
        .join(', ')}${untrackedEntries.length > 5 ? ', …' : ''}`,
      count: untrackedEntries.length,
    });
  }

  return { packages, unparsed, gaps };
}

function walkExports(
  node: unknown,
  label: string,
  add: (field: string, spec: unknown) => void,
): void {
  if (typeof node === 'string') {
    add(label, node);
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((child, i) => walkExports(child, `${label}[${i}]`, add));
    return;
  }
  if (isRecord(node)) {
    for (const [key, child] of Object.entries(node)) {
      walkExports(child, key.startsWith('.') ? `${label}["${key}"]` : `${label}.${key}`, add);
    }
  }
}

/** Resolve a manifest-relative specifier to a repo-relative path. */
function resolveFrom(dir: string, spec: string): string {
  const cleaned = spec.replace(/\\/g, '/').replace(/^\.\//, '');
  const joined = dir === '.' || dir === '' ? cleaned : path.posix.join(dir, cleaned);
  return path.posix.normalize(joined).replace(/^\.\//, '');
}

/**
 * Distinguishes a path from a bare package name. `exports` conditions can hold
 * either — "./dist/x.js" is a file, "some-pkg" is a redirect to a dependency.
 */
function looksLikePath(value: string): boolean {
  return value.startsWith('./') || value.startsWith('/') || value.startsWith('../');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function strRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) if (typeof v === 'string') out[k] = v;
  return out;
}

function depNames(value: unknown): string[] {
  return isRecord(value) ? Object.keys(value).sort() : [];
}

/** `workspaces` is either an array of globs or `{ packages: [...] }` (Yarn's older form). */
function workspaceGlobs(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (isRecord(value) && Array.isArray(value.packages)) {
    return value.packages.filter((v): v is string => typeof v === 'string');
  }
  return [];
}
