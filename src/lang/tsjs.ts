import { blankComments } from './strip.js';
import type { LanguagePack } from './types.js';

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
};

export const packs: LanguagePack[] = [tsJsPack];

/** The pack that claims a given file extension, if any. */
export function packForExtension(ext: string): LanguagePack | null {
  return packs.find((p) => p.extensions.includes(ext.toLowerCase())) ?? null;
}
