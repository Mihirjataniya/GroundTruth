import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { blankComments } from '../lang/strip.js';
import type { Gap } from '../types.js';

const MAX_CONFIGS = 200;
/** Guard against an `extends` cycle. */
const MAX_EXTENDS_DEPTH = 10;

export interface AliasConfig {
  /** Repo-relative directory the config lives in. Used to pick the nearest config for a file. */
  dir: string;
  /** Repo-relative baseUrl, or null when unset. */
  baseUrl: string | null;
  /** Alias pattern -> repo-relative target patterns, `*` preserved. */
  paths: Record<string, string[]>;
  /** Config file this came from. */
  path: string;
}

/**
 * Parse tsconfig-flavoured JSON.
 *
 * tsconfig.json is JSON with comments and trailing commas, which JSON.parse
 * rejects outright. Comments are blanked with the same scanner the import
 * extractor uses, so a `//` inside a string value survives.
 */
export function parseJsonc(raw: string): { value: unknown; error: string | null } {
  const withoutComments = blankComments(raw);
  const withoutTrailingCommas = withoutComments.replace(/,(\s*[}\]])/g, '$1');
  try {
    return { value: JSON.parse(withoutTrailingCommas), error: null };
  } catch (err) {
    return { value: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Read every tracked tsconfig/jsconfig into path-alias facts.
 *
 * All of them, not just the root: in a monorepo each package carries its own
 * aliases, and applying the root's to every file would invent edges that do
 * not exist. Callers pick the nearest config by directory.
 */
export async function collectAliasConfigs(
  root: string,
  trackedPaths: string[],
): Promise<{ configs: AliasConfig[]; gaps: Gap[] }> {
  const tracked = new Set(trackedPaths);
  const gaps: Gap[] = [];

  const configPaths = trackedPaths.filter((p) => {
    const base = path.posix.basename(p);
    return (
      (base === 'tsconfig.json' || base === 'jsconfig.json' || /^tsconfig\..+\.json$/.test(base)) &&
      !p.includes('node_modules/')
    );
  });

  const capped = configPaths.slice(0, MAX_CONFIGS);
  if (configPaths.length > capped.length) {
    gaps.push({
      kind: 'tsconfigs-truncated',
      detail: `Repository has ${configPaths.length} tsconfig files; only the first ${MAX_CONFIGS} were read. Imports relying on aliases from the rest will not resolve.`,
      count: configPaths.length - capped.length,
    });
  }

  const configs: AliasConfig[] = [];
  const unreadable: string[] = [];
  const externalExtends = new Set<string>();

  for (const configPath of capped) {
    const merged = await readWithExtends(root, configPath, tracked, 0, unreadable, externalExtends);
    if (!merged) continue;

    const dir = dirOf(configPath);
    const declaredIn = merged.declaredIn;
    const baseUrl =
      typeof merged.options.baseUrl === 'string'
        ? joinRepo(dirOf(declaredIn.baseUrl ?? configPath), merged.options.baseUrl)
        : null;

    const rawPaths = merged.options.paths;
    const paths: Record<string, string[]> = {};
    if (isRecord(rawPaths)) {
      // Alias targets are relative to baseUrl when one is set, otherwise to the
      // config that declared them.
      const anchor = baseUrl ?? dirOf(declaredIn.paths ?? configPath);
      for (const [pattern, targets] of Object.entries(rawPaths)) {
        if (!Array.isArray(targets)) continue;
        const resolved = targets
          .filter((t): t is string => typeof t === 'string')
          .map((t) => joinRepo(anchor, t));
        if (resolved.length) paths[pattern] = resolved;
      }
    }

    if (baseUrl !== null || Object.keys(paths).length > 0) {
      configs.push({ dir, baseUrl, paths, path: configPath });
    }
  }

  if (unreadable.length) {
    gaps.push({
      kind: 'tsconfig-unreadable',
      detail: `Could not read or parse: ${unreadable.slice(0, 5).join(', ')}${unreadable.length > 5 ? ', …' : ''}. Any path aliases they declare are missing, so imports using them will show as unresolved.`,
      count: unreadable.length,
    });
  }

  if (externalExtends.size) {
    gaps.push({
      kind: 'tsconfig-extends-external',
      detail: `tsconfig extends packages that are not tracked files (${[...externalExtends].slice(0, 5).join(', ')}). Compiler options they set — including path aliases — are not visible.`,
      count: externalExtends.size,
    });
  }

  // Longest directory first, so the nearest config to a file wins.
  configs.sort((a, b) => b.dir.length - a.dir.length || a.dir.localeCompare(b.dir));
  return { configs, gaps };
}

interface MergedOptions {
  options: Record<string, unknown>;
  /** Which config file declared each option that needs anchoring to a directory. */
  declaredIn: { baseUrl?: string; paths?: string };
}

/**
 * Resolve an `extends` chain, child overriding parent.
 *
 * Only relative extends can be followed — a config extending a published
 * package (`@tsconfig/node20`) points outside the repository, so its options
 * are genuinely unavailable rather than merely unread. That is recorded.
 */
async function readWithExtends(
  root: string,
  configPath: string,
  tracked: Set<string>,
  depth: number,
  unreadable: string[],
  externalExtends: Set<string>,
): Promise<MergedOptions | null> {
  if (depth > MAX_EXTENDS_DEPTH) return null;

  let raw: string;
  try {
    raw = await readFile(path.join(root, configPath), 'utf8');
  } catch {
    unreadable.push(configPath);
    return null;
  }

  const { value, error } = parseJsonc(raw);
  if (error || !isRecord(value)) {
    unreadable.push(`${configPath}${error ? ` (${error})` : ''}`);
    return null;
  }

  const own = isRecord(value.compilerOptions) ? value.compilerOptions : {};
  const declaredIn: MergedOptions['declaredIn'] = {};
  if (typeof own.baseUrl === 'string') declaredIn.baseUrl = configPath;
  if (isRecord(own.paths)) declaredIn.paths = configPath;

  const extendsList = Array.isArray(value.extends)
    ? value.extends.filter((v): v is string => typeof v === 'string')
    : typeof value.extends === 'string'
      ? [value.extends]
      : [];

  let inherited: Record<string, unknown> = {};
  const inheritedDeclaredIn: MergedOptions['declaredIn'] = {};

  for (const spec of extendsList) {
    if (!spec.startsWith('.')) {
      externalExtends.add(spec);
      continue;
    }
    const parentPath = joinRepo(dirOf(configPath), spec.endsWith('.json') ? spec : `${spec}.json`);
    if (!tracked.has(parentPath)) {
      unreadable.push(`${configPath} -> ${parentPath} (extends target not tracked)`);
      continue;
    }
    const parent = await readWithExtends(
      root,
      parentPath,
      tracked,
      depth + 1,
      unreadable,
      externalExtends,
    );
    if (!parent) continue;
    inherited = { ...inherited, ...parent.options };
    Object.assign(inheritedDeclaredIn, parent.declaredIn);
  }

  return {
    options: { ...inherited, ...own },
    declaredIn: { ...inheritedDeclaredIn, ...declaredIn },
  };
}

/** Pick the config nearest to a file: the deepest one whose directory contains it. */
export function aliasConfigFor(configs: AliasConfig[], filePath: string): AliasConfig | null {
  for (const c of configs) {
    if (c.dir === '.' || filePath.startsWith(`${c.dir}/`)) return c;
  }
  return null;
}

function dirOf(p: string): string {
  const d = path.posix.dirname(p);
  return d === '' ? '.' : d;
}

function joinRepo(dir: string, spec: string): string {
  const cleaned = spec.replace(/\\/g, '/');
  const joined = dir === '.' ? cleaned : path.posix.join(dir, cleaned);
  return path.posix.normalize(joined).replace(/^\.\//, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
