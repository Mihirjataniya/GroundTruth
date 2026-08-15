/**
 * A language pack is data, not a code branch.
 *
 * Adding a language should mean adding one of these — an extension list, a way
 * to pull specifiers out of a source file, and the extensions to try when a
 * specifier omits one. It should never mean editing the collector.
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
}
