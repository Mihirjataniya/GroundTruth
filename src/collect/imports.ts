import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { packForExtension, packs } from '../lang/tsjs.js';
import type { LanguagePack } from '../lang/types.js';
import type {
  ExternalImportFact,
  FileFact,
  Gap,
  ImportEdge,
  ImportFacts,
  PackageManifestFact,
  UnresolvedImportFact,
} from '../types.js';
import { aliasConfigFor, collectAliasConfigs, type AliasConfig } from './tsconfig.js';

const READ_CONCURRENCY = 32;
/** Minified bundles and generated blobs produce noise, not architecture. */
const MAX_SOURCE_BYTES = 2_000_000;
const MAX_SCAN_FILES = 50_000;

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http',
  'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'sys',
  'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
]);

export interface WorkspaceTarget {
  dir: string;
  /** Tracked entry files declared by that package's manifest. */
  entries: string[];
}

export interface ResolveContext {
  pack: LanguagePack;
  tracked: Set<string>;
  aliasConfigs: AliasConfig[];
  /** Package name -> location, for imports that cross workspace boundaries. */
  workspaces: Map<string, WorkspaceTarget>;
  /** Every dependency named by any manifest in the repo. */
  declaredDeps: Set<string>;
}

export type Resolution =
  | { kind: 'internal'; path: string }
  | { kind: 'external'; name: string; builtin: boolean; declared: boolean }
  | { kind: 'unresolved'; reason: string };

/**
 * Resolve one specifier to a tracked file, an external package, or nothing.
 *
 * Pure and exported, because this is where "derived, not guessed" is won or
 * lost: every branch either produces a path that exists in the repository or
 * an explicit reason it could not. There is no fallback that invents an edge.
 */
export function resolveSpecifier(fromFile: string, rawSpec: string, ctx: ResolveContext): Resolution {
  if (rawSpec.startsWith('node:')) {
    return { kind: 'external', name: rawSpec, builtin: true, declared: true };
  }

  const spec = stripBundlerQuery(rawSpec);

  // Relative — the common case, and the only one that needs no configuration.
  if (spec.startsWith('./') || spec.startsWith('../')) {
    const base = joinFrom(path.posix.dirname(fromFile), spec);
    const hit = probe(base, ctx);
    return hit
      ? { kind: 'internal', path: hit }
      : { kind: 'unresolved', reason: 'target-missing' };
  }

  if (spec.startsWith('/')) {
    return { kind: 'unresolved', reason: 'absolute-specifier' };
  }

  // package.json `imports` (#alias). Resolving these needs the imports map,
  // which this version does not read — so it says so rather than guessing.
  if (spec.startsWith('#')) {
    return { kind: 'unresolved', reason: 'subpath-imports-unsupported' };
  }

  if (NODE_BUILTINS.has(spec)) {
    return { kind: 'external', name: spec, builtin: true, declared: true };
  }

  // tsconfig `paths` win over everything else: they are an explicit statement
  // about where a specifier points.
  const config = aliasConfigFor(ctx.aliasConfigs, fromFile);
  if (config) {
    const aliased = matchAlias(config, spec);
    if (aliased.matched) {
      for (const candidate of aliased.targets) {
        const hit = probe(candidate, ctx);
        if (hit) return { kind: 'internal', path: hit };
      }
      return { kind: 'unresolved', reason: 'alias-target-missing' };
    }
  }

  const pkgName = packageNameOf(spec);

  // A sibling workspace package is a real internal edge, even though the
  // specifier looks external.
  const workspace = ctx.workspaces.get(pkgName);
  if (workspace) {
    const subpath = spec.slice(pkgName.length).replace(/^\//, '');
    if (subpath) {
      const hit = probe(path.posix.join(workspace.dir, subpath), ctx);
      if (hit) return { kind: 'internal', path: hit };
      return { kind: 'unresolved', reason: 'workspace-subpath-missing' };
    }
    if (workspace.entries.length) return { kind: 'internal', path: workspace.entries[0]! };
    const fallback =
      probe(path.posix.join(workspace.dir, 'index'), ctx) ??
      probe(path.posix.join(workspace.dir, 'src/index'), ctx);
    if (fallback) return { kind: 'internal', path: fallback };
    return { kind: 'unresolved', reason: 'workspace-entry-unknown' };
  }

  // A declared dependency is strong evidence the specifier is external, and it
  // stops a baseUrl probe from matching a same-named directory by accident.
  if (ctx.declaredDeps.has(pkgName)) {
    return { kind: 'external', name: pkgName, builtin: false, declared: true };
  }

  if (config?.baseUrl !== null && config?.baseUrl !== undefined) {
    const hit = probe(path.posix.join(config.baseUrl, spec), ctx);
    if (hit) return { kind: 'internal', path: hit };
  }

  return { kind: 'external', name: pkgName, builtin: false, declared: false };
}

/**
 * Try the candidate paths a specifier could mean, in priority order.
 *
 * Returns only paths that are tracked files — a resolution that cannot be
 * pointed at a real file is not a resolution.
 */
function probe(base: string, ctx: ResolveContext): string | null {
  const clean = base.replace(/\/+$/, '');
  if (ctx.tracked.has(clean)) return clean;

  const ext = path.posix.extname(clean);
  if (ext) {
    const stem = clean.slice(0, -ext.length);
    for (const candidate of ctx.pack.rewriteExtension(ext)) {
      if (ctx.tracked.has(stem + candidate)) return stem + candidate;
    }
  }

  for (const e of ctx.pack.resolveExtensions) {
    if (ctx.tracked.has(clean + e)) return clean + e;
  }

  for (const idx of ctx.pack.indexNames) {
    for (const e of ctx.pack.resolveExtensions) {
      const candidate = `${clean}/${idx}${e}`;
      if (ctx.tracked.has(candidate)) return candidate;
    }
  }

  return null;
}

/** Apply tsconfig `paths`, honouring the single-`*` wildcard TypeScript allows. */
function matchAlias(config: AliasConfig, spec: string): { matched: boolean; targets: string[] } {
  for (const [pattern, targets] of Object.entries(config.paths)) {
    const star = pattern.indexOf('*');
    if (star === -1) {
      if (pattern === spec) return { matched: true, targets };
      continue;
    }
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (spec.length >= prefix.length + suffix.length && spec.startsWith(prefix) && spec.endsWith(suffix)) {
      const wildcard = spec.slice(prefix.length, spec.length - suffix.length);
      return { matched: true, targets: targets.map((t) => t.replace('*', wildcard)) };
    }
  }
  return { matched: false, targets: [] };
}

/**
 * Drop a bundler query suffix.
 *
 * Vite, webpack and Rollup all accept `./Thing.tsx?raw`, `?url`, `?worker`,
 * `?inline` and similar, which change how the module is loaded but not which
 * file is meant. Left in place they resolve to nothing, so a real dependency
 * on a real file is reported as missing — one project had seven imports of
 * files that plainly existed disappear this way.
 */
function stripBundlerQuery(spec: string): string {
  const q = spec.indexOf('?');
  return q > 0 ? spec.slice(0, q) : spec;
}

/** 'lodash/fp' -> 'lodash', '@scope/pkg/sub' -> '@scope/pkg'. */
function packageNameOf(spec: string): string {
  const parts = spec.split('/');
  if (spec.startsWith('@') && parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return parts[0] ?? spec;
}

function joinFrom(dir: string, spec: string): string {
  const joined = dir === '.' || dir === '' ? spec : path.posix.join(dir, spec);
  return path.posix.normalize(joined).replace(/^\.\//, '');
}

/**
 * Scan every source file a language pack claims and resolve its imports.
 */
export async function collectImports(
  root: string,
  files: FileFact[],
  packages: PackageManifestFact[],
): Promise<{ imports: ImportFacts; gaps: Gap[] }> {
  const trackedPaths = files.map((f) => f.path);
  const tracked = new Set(trackedPaths);
  const { configs, gaps: configGaps } = await collectAliasConfigs(root, trackedPaths);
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

      const ctx: ResolveContext = { pack, tracked, aliasConfigs: configs, workspaces, declaredDeps };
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
      packs: packs.map((p) => p.id),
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
