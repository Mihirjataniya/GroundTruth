import path from 'node:path';
import { aliasConfigFor, type AliasConfig } from '../collect/tsconfig.js';
import { blankComments } from './strip.js';
import type { LanguagePack, ResolveContext, Resolution } from './types.js';

export const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http',
  'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'sys',
  'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
]);

/**
 * Every form that names another module.
 *
 * Regex rather than a parser, per the design: enough to find specifiers, costs
 * nothing to run, needs no compile step. Comments are blanked before these
 * run, so the only remaining false-positive source is an import-shaped string
 * literal. Two rules keep those from producing wrong edges:
 *
 * Statement forms are anchored to the start of a line. Without the anchor, the
 * word "import" ending a sentence inside a string — `'…for a dynamic import'`
 * — reads as a side-effect import whose specifier runs to the next quote. An
 * import statement not at the start of its line is vanishingly rare, and a
 * false edge is a lie while a missed one only makes fan-in conservative.
 *
 * And a specifier can never span a line break. Without that rule, an import
 * inside a code sample in a string ran past its closing quote and swallowed
 * the lines after it — one real project produced a "specifier" containing a
 * newline and a block of JSX.
 */
const SPEC = String.raw`([^'"\n]+)`;

const PATTERNS: RegExp[] = [
  // import x from 'y' / export { a } from 'y' / import type { T } from 'y'
  new RegExp(String.raw`^[ \t]*(?:import|export)\b[^;'"()]*?\bfrom\s*['"]${SPEC}['"]`, 'gm'),
  // import 'y'  (side-effect only)
  new RegExp(String.raw`^[ \t]*import\s*['"]${SPEC}['"]`, 'gm'),
  // export * from 'y' / export * as ns from 'y'
  new RegExp(String.raw`^[ \t]*export\s*\*\s*(?:as\s+[\w$]+\s*)?from\s*['"]${SPEC}['"]`, 'gm'),
  // import('y') — dynamic, genuinely mid-expression so it cannot be anchored.
  // `import.meta` cannot match: the paren is required.
  new RegExp(String.raw`\bimport\s*\(\s*['"]${SPEC}['"]\s*\)`, 'g'),
  // require('y')
  new RegExp(String.raw`\brequire\s*\(\s*['"]${SPEC}['"]\s*\)`, 'g'),
];

export const tsJsPack: LanguagePack = {
  id: 'ts-js',

  extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],

  // TypeScript sources are tried before JavaScript: in a project that ships
  // both, the .ts file is the one a reader should be sent to.
  resolveExtensions: ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs'],

  indexNames: ['index'],

  extractSpecifiers(source: string): string[] {
    const clean = blankComments(source);
    const found: string[] = [];
    for (const pattern of PATTERNS) {
      pattern.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = pattern.exec(clean)) !== null) {
        const spec = m[1];
        if (spec) found.push(spec);
      }
    }
    return [...new Set(found)];
  },

  rewriteExtension(ext: string): string[] {
    switch (ext) {
      // TS emits ESM importing './x.js' from a file that is './x.ts' on disk.
      case '.js':
        return ['.js', '.ts', '.tsx', '.d.ts'];
      case '.mjs':
        return ['.mjs', '.mts', '.d.mts'];
      case '.cjs':
        return ['.cjs', '.cts', '.d.cts'];
      case '.jsx':
        return ['.jsx', '.tsx'];
      default:
        return [ext];
    }
  },

  resolve: resolveNodeSpecifier,
};

/**
 * Resolve one specifier under Node and TypeScript's rules.
 *
 * Every branch either produces a path that exists in the repository or an
 * explicit reason it could not. There is no fallback that invents an edge.
 */
export function resolveNodeSpecifier(
  fromFile: string,
  rawSpec: string,
  ctx: ResolveContext,
): Resolution {
  if (rawSpec.startsWith('node:')) {
    return { kind: 'external', name: rawSpec, builtin: true, declared: true };
  }

  const spec = stripBundlerQuery(rawSpec);

  // Relative — the common case, and the only one that needs no configuration.
  if (spec.startsWith('./') || spec.startsWith('../')) {
    const base = joinFrom(path.posix.dirname(fromFile), spec);
    const hit = ctx.probe(base);
    return hit ? { kind: 'internal', path: hit } : { kind: 'unresolved', reason: 'target-missing' };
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
        const hit = ctx.probe(candidate);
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
      const hit = ctx.probe(path.posix.join(workspace.dir, subpath));
      if (hit) return { kind: 'internal', path: hit };
      return { kind: 'unresolved', reason: 'workspace-subpath-missing' };
    }
    if (workspace.entries.length) return { kind: 'internal', path: workspace.entries[0]! };
    const fallback =
      ctx.probe(path.posix.join(workspace.dir, 'index')) ??
      ctx.probe(path.posix.join(workspace.dir, 'src/index'));
    if (fallback) return { kind: 'internal', path: fallback };
    return { kind: 'unresolved', reason: 'workspace-entry-unknown' };
  }

  // A declared dependency is strong evidence the specifier is external, and it
  // stops a baseUrl probe from matching a same-named directory by accident.
  if (ctx.declaredDeps.has(pkgName)) {
    return { kind: 'external', name: pkgName, builtin: false, declared: true };
  }

  if (config?.baseUrl !== null && config?.baseUrl !== undefined) {
    const hit = ctx.probe(path.posix.join(config.baseUrl, spec));
    if (hit) return { kind: 'internal', path: hit };
  }

  return { kind: 'external', name: pkgName, builtin: false, declared: false };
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
