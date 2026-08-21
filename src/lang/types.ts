import type { AliasConfig } from '../collect/tsconfig.js';

/**
 * What a specifier turned out to mean.
 *
 * Every branch either names a file that exists in the repository or states why
 * it could not. There is deliberately no fallback that invents an edge.
 */
export type Resolution =
  | { kind: 'internal'; path: string }
  | { kind: 'external'; name: string; builtin: boolean; declared: boolean }
  | { kind: 'unresolved'; reason: string };

export interface WorkspaceTarget {
  dir: string;
  /** Tracked entry files declared by that package's manifest. */
  entries: string[];
}

/**
 * Everything a pack needs to turn a specifier into a path.
 *
 * The first four fields are language-neutral. The last two are TypeScript's
 * own configuration, carried here rather than in a per-language bag because
 * the collector already has to build them and a pack that does not care simply
 * never reads them.
 */
export interface ResolveContext {
  pack: LanguagePack;
  /** Every file tracked at HEAD. A resolution must land on one of these. */
  tracked: Set<string>;
  /** Every dependency named by any manifest in the repository. */
  declaredDeps: Set<string>;
  /**
   * Repo-relative directories that absolute imports are resolved against.
   * Always includes '' for the repository root.
   */
  sourceRoots: string[];
  /**
   * Try the paths a base could mean — exact, plus extensions, plus a directory
   * index — and return the first that is a tracked file.
   */
  probe(base: string): string | null;
  aliasConfigs: AliasConfig[];
  /** Package name -> location, for imports that cross workspace boundaries. */
  workspaces: Map<string, WorkspaceTarget>;
}

/**
 * A language pack is data plus one resolver, not a code branch.
 *
 * Adding a language means adding one of these. It must never mean editing the
 * collector: the collector reads files, hands each one to whichever pack claims
 * its extension, and records what comes back.
 *
 * Resolution lives here rather than in the collector because it is where
 * languages actually differ. Node's rules — `node:` builtins, `@scope/pkg`
 * names, tsconfig `paths` — say nothing about Python, whose relative imports
 * are leading dots and whose packages are directories holding `__init__.py`.
 */
export interface LanguagePack {
  /** Stable identifier recorded in the output, e.g. 'ts-js'. */
  id: string;
  /** Source extensions this pack claims, lowercased and dot-prefixed. */
  extensions: string[];
  /**
   * Extensions tried, in order, when resolving a specifier that has none.
   * Order is significant: the first tracked candidate wins.
   */
  resolveExtensions: string[];
  /** Index basenames tried when a specifier resolves to a directory. */
  indexNames: string[];
  /** Pull every module specifier out of one source file. */
  extractSpecifiers(source: string): string[];
  /**
   * Rewrite an explicit extension to the extensions that could hold its
   * source. TypeScript's ESM output imports `./x.js` while the file on disk is
   * `./x.ts`, so without this every internal import in a modern TS project
   * resolves to nothing.
   */
  rewriteExtension(ext: string): string[];
  /** Turn one specifier into a file, a package, or a stated reason it is neither. */
  resolve(fromFile: string, spec: string, ctx: ResolveContext): Resolution;
}
