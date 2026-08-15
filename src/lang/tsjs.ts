import { blankComments } from './strip.js';
import type { LanguagePack } from './types.js';

/**
 * Every form that names another module.
 *
 * Regex rather than a parser, per the design: it is enough to find specifiers,
 * costs nothing to run, and needs no compile step. Comments are blanked before
 * these run, so the only remaining false-positive source is an import-shaped
 * string literal — rare, and it would produce an unresolved specifier rather
 * than a wrong edge.
 */
/**
 * Statement forms are anchored to the start of a line.
 *
 * Without the anchor, the word "import" ending a sentence inside a string —
 * `it('does not mistake import.meta for a dynamic import', () => {` — reads as
 * a side-effect import whose specifier runs to the next quote, producing an
 * edge to something that was never imported. An import statement that is not
 * at the start of its line is vanishingly rare; a false edge is a lie, while a
 * missed one only makes fan-in conservative.
 */
const PATTERNS: RegExp[] = [
  // import x from 'y' / export { a } from 'y' / import type { T } from 'y'
  /^[ \t]*(?:import|export)\b[^;'"()]*?\bfrom\s*['"]([^'"]+)['"]/gm,
  // import 'y'  (side-effect only)
  /^[ \t]*import\s*['"]([^'"]+)['"]/gm,
  // export * from 'y' / export * as ns from 'y'
  /^[ \t]*export\s*\*\s*(?:as\s+[\w$]+\s*)?from\s*['"]([^'"]+)['"]/gm,
  // import('y') — dynamic, genuinely mid-expression so it cannot be anchored.
  // `import.meta` cannot match: the paren is required.
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  // require('y')
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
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
};

export const packs: LanguagePack[] = [tsJsPack];

/** The pack that claims a given file extension, if any. */
export function packForExtension(ext: string): LanguagePack | null {
  return packs.find((p) => p.extensions.includes(ext.toLowerCase())) ?? null;
}
