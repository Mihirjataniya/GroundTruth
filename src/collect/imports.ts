import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { packForExtension, packs } from '../lang/index.js';
import type { LanguagePack, ResolveContext, Resolution, WorkspaceTarget } from '../lang/types.js';
import type {
  ExternalImportFact,
  FileFact,
  Gap,
  ImportEdge,
  ImportFacts,
  PackageManifestFact,
  PythonManifestFact,
  UnresolvedImportFact,
} from '../types.js';
import { collectAliasConfigs } from './tsconfig.js';

const READ_CONCURRENCY = 32;
/** Minified bundles and generated blobs produce noise, not architecture. */
const MAX_SOURCE_BYTES = 2_000_000;
const MAX_SCAN_FILES = 50_000;

export type { WorkspaceTarget, ResolveContext, Resolution } from '../lang/types.js';

/**
 * Resolve one specifier by handing it to the pack that claims the file.
 *
 * Kept as a named export because this is where "derived, not guessed" is won
 * or lost, and because the rules differ enough between languages that the
 * collector must not hold any of them: Node's `@scope/pkg` names and tsconfig
 * aliases say nothing about Python, whose relative imports are leading dots.
 */
export function resolveSpecifier(fromFile: string, rawSpec: string, ctx: ResolveContext): Resolution {
  return ctx.pack.resolve(fromFile, rawSpec, ctx);
}

/**
 * Try the candidate paths a specifier could mean, in priority order.
 *
 * Returns only paths that are tracked files — a resolution that cannot be
 * pointed at a real file is not a resolution. Shared by every pack: the
 * candidate *names* are language-specific and come from the pack, but the
 * question asked of each of them is not.
 */
export function probeWith(base: string, pack: LanguagePack, tracked: Set<string>): string | null {
  const clean = base.replace(/\/+$/, '');
  if (clean === '') return null;
  if (tracked.has(clean)) return clean;

  const ext = path.posix.extname(clean);
  if (ext) {
    const stem = clean.slice(0, -ext.length);
    for (const candidate of pack.rewriteExtension(ext)) {
      if (tracked.has(stem + candidate)) return stem + candidate;
    }
  }

  for (const e of pack.resolveExtensions) {
    if (tracked.has(clean + e)) return clean + e;
  }

  for (const idx of pack.indexNames) {
    for (const e of pack.resolveExtensions) {
      const candidate = `${clean}/${idx}${e}`;
      if (tracked.has(candidate)) return candidate;
    }
  }

  return null;
}

/**
 * Directories an absolute import is resolved against.
 *
 * The repository root always counts. `src/` is added when it exists because
 * the src-layout is the recommended Python packaging shape, and under it
 * `import myapp` means `src/myapp/` — a path that resolves against nothing
 * else. Both are read off the tracked file list rather than assumed.
 */
export function sourceRootsOf(trackedPaths: string[]): string[] {
  const roots = new Set<string>(['']);
  for (const p of trackedPaths) {
    if (p.startsWith('src/')) roots.add('src');
    // A directory holding a Python packaging manifest is an import root for
    // the package it declares.
    const base = path.posix.basename(p);
    if (base === 'pyproject.toml' || base === 'setup.py' || base === 'setup.cfg') {
      const dir = path.posix.dirname(p);
      roots.add(dir === '.' ? '' : dir);
      if (trackedPaths.some((t) => t.startsWith(dir === '.' ? 'src/' : `${dir}/src/`))) {
        roots.add(dir === '.' ? 'src' : `${dir}/src`);
      }
    }
  }
  return [...roots].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/**
 * Scan every source file a language pack claims and resolve its imports.
 */
export async function collectImports(
  root: string,
  files: FileFact[],
  packages: PackageManifestFact[],
  pythonPackages: PythonManifestFact[] = [],
): Promise<{ imports: ImportFacts; gaps: Gap[] }> {
  const trackedPaths = files.map((f) => f.path);
  const tracked = new Set(trackedPaths);
  const { configs, gaps: configGaps } = await collectAliasConfigs(root, trackedPaths);
  const sourceRoots = sourceRootsOf(trackedPaths);
  const gaps: Gap[] = [...configGaps];

  const workspaces = new Map<string, WorkspaceTarget>();
  const declaredDeps = new Set<string>();
  for (const pkg of packages) {
    for (const list of [
      pkg.dependencies,
      pkg.devDependencies,
      pkg.peerDependencies,
      pkg.optionalDependencies,
    ]) {
      for (const d of list) declaredDeps.add(d);
    }
    // The root package is skipped: it owns the whole repository, so treating
    // its name as a workspace target would let any specifier that happens to
    // match it resolve to a root-level index file that has nothing to do with
    // the import.
    if (pkg.name && pkg.path !== 'package.json') {
      workspaces.set(pkg.name, {
        dir: path.posix.dirname(pkg.path),
        entries: pkg.entryPoints.filter((e) => e.tracked).map((e) => e.path),
      });
    }
  }

  for (const pkg of pythonPackages) {
    for (const d of pkg.dependencies) declaredDeps.add(d);
    for (const d of pkg.optionalDependencies) declaredDeps.add(d);
  }

  const scannable = files.filter(
    (f) =>
      packForExtension(f.ext) !== null &&
      !f.path.includes('node_modules/') &&
      !f.path.endsWith('.min.js'),
  );
  const unclaimed = files.length - scannable.length;

  const oversized = scannable.filter((f) => (f.bytes ?? 0) > MAX_SOURCE_BYTES);
  const eligible = scannable.filter((f) => (f.bytes ?? 0) <= MAX_SOURCE_BYTES);
  const capped = eligible.slice(0, MAX_SCAN_FILES);

  // Which packs actually ran, rather than which are registered. With one pack
  // the distinction was invisible; with two, naming a pack that claimed nothing
  // would report a pure TypeScript repository as having been scanned for Python.
  const packsUsed = new Set<string>();
  for (const f of capped) {
    const pack = packForExtension(f.ext);
    if (pack) packsUsed.add(pack.id);
  }
  const ranPython = packsUsed.has('python');

  if (oversized.length) {
    gaps.push({
      kind: 'source-oversized',
      detail: `Source files larger than ${MAX_SOURCE_BYTES} bytes were skipped (usually bundles or generated code). Imports they declare are missing from the graph.`,
      count: oversized.length,
    });
  }
  if (eligible.length > capped.length) {
    gaps.push({
      kind: 'scan-truncated',
      detail: `Only the first ${MAX_SCAN_FILES} source files were scanned for imports.`,
      count: eligible.length - capped.length,
    });
  }

  const edgeKeys = new Set<string>();
  const edges: ImportEdge[] = [];
  const unresolved: UnresolvedImportFact[] = [];
  const externals = new Map<string, ExternalImportFact>();
  let specifierCount = 0;
  let resolvedCount = 0;
  const unreadable: string[] = [];

  let cursor = 0;
  const worker = async () => {
    while (cursor < capped.length) {
      const file = capped[cursor++]!;
      const pack = packForExtension(file.ext);
      if (!pack) continue;

      let source: string;
      try {
        source = await readFile(path.join(root, file.path), 'utf8');
      } catch {
        unreadable.push(file.path);
        continue;
      }

      const ctx: ResolveContext = {
        pack,
        tracked,
        declaredDeps,
        sourceRoots,
        probe: (base) => probeWith(base, pack, tracked),
        aliasConfigs: configs,
        workspaces,
      };
      const seenExternalHere = new Set<string>();

      for (const spec of pack.extractSpecifiers(source)) {
        specifierCount++;
        const result = resolveSpecifier(file.path, spec, ctx);

        if (result.kind === 'internal') {
          resolvedCount++;
          // A file importing itself is a cycle of one and adds nothing.
          if (result.path === file.path) continue;
          const key = `${file.path}\0${result.path}`;
          if (!edgeKeys.has(key)) {
            edgeKeys.add(key);
            edges.push({ from: file.path, to: result.path, via: spec });
          }
        } else if (result.kind === 'external') {
          resolvedCount++;
          const existing = externals.get(result.name);
          // importedBy counts files, so a package imported five times in one
          // file still counts once.
          if (existing) {
            if (!seenExternalHere.has(result.name)) existing.importedBy++;
          } else {
            externals.set(result.name, {
              name: result.name,
              builtin: result.builtin,
              declared: result.declared,
              importedBy: 1,
            });
          }
          seenExternalHere.add(result.name);
        } else {
          unresolved.push({ from: file.path, specifier: spec, reason: result.reason });
        }
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(READ_CONCURRENCY, capped.length) }, () => worker()),
  );

  if (unreadable.length) {
    gaps.push({
      kind: 'source-unreadable',
      detail: `Source files could not be read, so their imports are missing from the graph.`,
      count: unreadable.length,
    });
  }

  if (unresolved.length) {
    const byReason = new Map<string, number>();
    for (const u of unresolved) byReason.set(u.reason, (byReason.get(u.reason) ?? 0) + 1);
    gaps.push({
      kind: 'imports-unresolved',
      detail:
        `Specifiers that could not be pointed at a real file or package (` +
        `${[...byReason].map(([r, c]) => `${r}: ${c}`).join(', ')}). ` +
        `Fan-in for their targets is understated by this much.`,
      count: unresolved.length,
    });
  }

  // Python is the one ecosystem where the name you import and the name a
  // manifest declares routinely differ — `import yaml` against `PyYAML`. The
  // mapping that reconciles them is a fixed table and cannot be complete, so
  // anything it misses appears as undeclared and the reader is told why.
  const undeclared = [...externals.values()].filter((e) => !e.declared && !e.builtin);
  if (ranPython && undeclared.length > 0) {
    gaps.push({
      kind: 'python-distribution-names',
      detail:
        'A Python package can be imported under a different name than the one a manifest declares (`import yaml` for `PyYAML`). Common cases are mapped, but the table is not exhaustive, so a package listed as imported-but-undeclared may in fact be declared under its distribution name.',
      count: undeclared.length,
    });
  }

  if (unclaimed > 0) {
    const byExt = new Map<string, number>();
    for (const f of files) {
      if (packForExtension(f.ext) === null) byExt.set(f.ext || '(none)', (byExt.get(f.ext || '(none)') ?? 0) + 1);
    }
    const top = [...byExt].sort((a, b) => b[1] - a[1]).slice(0, 6);
    gaps.push({
      kind: 'fan-in-partial',
      detail: `Fan-in covers ${capped.length} of ${files.length} tracked files. No language pack claims the rest (${top.map(([e, c]) => `${e}: ${c}`).join(', ')}), so nothing they import is counted.`,
      count: unclaimed,
    });
  }

  return {
    imports: {
      packs: packs.filter((p) => packsUsed.has(p.id)).map((p) => p.id),
      scannedFiles: capped.length,
      unclaimedFiles: unclaimed,
      edges,
      externals: [...externals.values()].sort((a, b) => b.importedBy - a.importedBy || a.name.localeCompare(b.name)),
      unresolved,
      resolvedRatio: specifierCount === 0 ? 1 : resolvedCount / specifierCount,
    },
    gaps,
  };
}
