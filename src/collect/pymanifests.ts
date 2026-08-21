import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { Gap, PythonManifestFact } from '../types.js';

/** Ceiling on Python manifests read from disk, mirroring the package.json cap. */
const MAX_MANIFESTS = 500;

const REQUIREMENTS = /(^|\/)requirements[\w.-]*\.txt$/i;

/**
 * Strip a PEP 508 requirement down to its distribution name.
 *
 * `Django>=4.2`, `django[argon2]`, `django ; python_version < "3.9"` and
 * `Django @ git+https://…` are all the same package. Everything after the name
 * describes which version or when, which is not what the import graph asks.
 */
export function requirementName(line: string): string | null {
  const withoutComment = line.split('#')[0]!.trim();
  if (!withoutComment) return null;

  // Flags and includes (`-r base.txt`, `-e .`, `--index-url …`) name no package.
  if (withoutComment.startsWith('-')) return null;
  // A bare path or URL requirement carries no reliable distribution name.
  if (/^(https?|git\+|file:)/i.test(withoutComment)) return null;

  const name = withoutComment.split(/[[<>=!~;@\s]/)[0]!.trim();
  return /^[A-Za-z0-9._-]+$/.test(name) ? name : null;
}

/** Parse a requirements file into the distribution names it pins. */
export function parseRequirements(raw: string): string[] {
  const names: string[] = [];
  for (const line of raw.split('\n')) {
    const name = requirementName(line);
    if (name) names.push(name);
  }
  return [...new Set(names)];
}

export interface PyprojectParseResult {
  manifest: PythonManifestFact | null;
  error: string | null;
}

/**
 * Parse one pyproject.toml into facts.
 *
 * Both layouts are read. PEP 621 puts dependencies in `[project]` as a list of
 * requirement strings; Poetry puts them in `[tool.poetry.dependencies]` as a
 * table whose *keys* are the package names. A parser that knew only one would
 * report a large share of real Python projects as declaring nothing, and every
 * import in them as undeclared.
 */
export function parsePyproject(raw: string, manifestPath: string): PyprojectParseResult {
  let doc: unknown;
  try {
    doc = parseToml(raw);
  } catch (err) {
    return { manifest: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (!isRecord(doc)) return { manifest: null, error: 'pyproject.toml is not a table' };

  const project = isRecord(doc.project) ? doc.project : null;
  const poetry =
    isRecord(doc.tool) && isRecord(doc.tool.poetry) ? (doc.tool.poetry as Record<string, unknown>) : null;

  const dependencies = new Set<string>();
  const optionalDependencies = new Set<string>();

  for (const entry of stringArray(project?.dependencies)) {
    const name = requirementName(entry);
    if (name) dependencies.add(name);
  }

  // PEP 621 extras: a table of group name -> requirement strings.
  if (isRecord(project?.['optional-dependencies'])) {
    for (const group of Object.values(project['optional-dependencies'] as Record<string, unknown>)) {
      for (const entry of stringArray(group)) {
        const name = requirementName(entry);
        if (name) optionalDependencies.add(name);
      }
    }
  }

  // PEP 735 dependency groups, a top-level table rather than part of
  // `[project]`. Flask, and a growing share of modern projects, declare every
  // development dependency here — read only `[project]` and they all come back
  // as imported but declared nowhere.
  for (const group of Object.values(asRecord(doc['dependency-groups']))) {
    for (const entry of stringArray(group)) {
      const name = requirementName(entry);
      if (name) optionalDependencies.add(name);
    }
  }

  if (poetry) {
    // Poetry names the package in the key, so `python = "^3.11"` appears here
    // as a dependency. It is the interpreter, not a package, and listing it
    // would put `python` in the imported-but-undeclared reasoning.
    for (const name of Object.keys(asRecord(poetry.dependencies))) {
      if (name.toLowerCase() !== 'python') dependencies.add(name);
    }
    for (const name of Object.keys(asRecord(poetry['dev-dependencies']))) {
      if (name.toLowerCase() !== 'python') optionalDependencies.add(name);
    }
    // Poetry 1.2+ groups: [tool.poetry.group.<name>.dependencies]
    for (const group of Object.values(asRecord(poetry.group))) {
      if (!isRecord(group)) continue;
      for (const name of Object.keys(asRecord(group.dependencies))) {
        if (name.toLowerCase() !== 'python') optionalDependencies.add(name);
      }
    }
  }

  return {
    manifest: {
      path: manifestPath,
      kind: 'pyproject',
      name: str(project?.name) ?? str(poetry?.name),
      version: str(project?.version) ?? str(poetry?.version),
      requiresPython: str(project?.['requires-python']) ?? null,
      dependencies: [...dependencies].sort(),
      optionalDependencies: [...optionalDependencies].sort(),
    },
    error: null,
  };
}

/**
 * Read every tracked Python manifest into dependency facts.
 *
 * Found by filtering the tracked file list, like the package.json pass, so
 * .gitignore compliance comes for free and a vendored virtualenv cannot be
 * mistaken for the project's own declarations.
 */
export async function collectPythonManifests(
  root: string,
  trackedPaths: string[],
): Promise<{ manifests: PythonManifestFact[]; gaps: Gap[] }> {
  const gaps: Gap[] = [];

  const candidates = trackedPaths.filter((p) => {
    if (p.includes('node_modules/') || p.includes('site-packages/')) return false;
    const base = path.posix.basename(p);
    return base === 'pyproject.toml' || REQUIREMENTS.test(p) || base === 'Pipfile';
  });

  const capped = candidates.slice(0, MAX_MANIFESTS);
  if (candidates.length > capped.length) {
    gaps.push({
      kind: 'python-manifests-capped',
      detail: `Only the first ${MAX_MANIFESTS} Python manifests were read.`,
      count: candidates.length - capped.length,
    });
  }

  const manifests: PythonManifestFact[] = [];
  const unreadable: string[] = [];
  const unparsed: string[] = [];

  for (const relative of capped) {
    let raw: string;
    try {
      raw = await readFile(path.join(root, relative), 'utf8');
    } catch {
      unreadable.push(relative);
      continue;
    }

    const base = path.posix.basename(relative);

    if (base === 'pyproject.toml') {
      const { manifest, error } = parsePyproject(raw, relative);
      if (manifest) manifests.push(manifest);
      else {
        unparsed.push(relative);
        gaps.push({
          kind: 'pyproject-unparsed',
          detail: `${relative} could not be parsed as TOML (${error}), so the dependencies it declares are unknown.`,
        });
      }
      continue;
    }

    if (base === 'Pipfile') {
      // Pipfile is TOML, but its `[packages]` table uses the same shape as
      // Poetry's. Read only that much rather than claiming full support.
      try {
        const doc = parseToml(raw);
        if (isRecord(doc)) {
          manifests.push({
            path: relative,
            kind: 'pipfile',
            name: null,
            version: null,
            requiresPython: null,
            dependencies: Object.keys(asRecord(doc.packages)).sort(),
            optionalDependencies: Object.keys(asRecord(doc['dev-packages'])).sort(),
          });
        }
      } catch {
        unparsed.push(relative);
      }
      continue;
    }

    manifests.push({
      path: relative,
      kind: 'requirements',
      name: null,
      version: null,
      requiresPython: null,
      // A file named requirements-dev.txt declares development dependencies,
      // but nothing in the format says so — the convention is a filename, and
      // treating a filename as a fact is exactly the guess this tool refuses.
      dependencies: parseRequirements(raw),
      optionalDependencies: [],
    });
  }

  if (unreadable.length) {
    gaps.push({
      kind: 'python-manifest-unreadable',
      detail: 'Python manifests are tracked by git but could not be read from disk.',
      count: unreadable.length,
    });
  }

  return { manifests: manifests.sort((a, b) => a.path.localeCompare(b.path)), gaps };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}
