import { describe, expect, it } from 'vitest';
import { blankComments } from '../src/lang/strip.js';
import { tsJsPack } from '../src/lang/tsjs.js';

const extract = (src: string) => tsJsPack.extractSpecifiers(src);

describe('blankComments', () => {
  it('does not treat the // in a URL as a comment', () => {
    const src = `import a from './a.js';\nconst u = 'https://example.com/x';`;
    expect(blankComments(src)).toContain("'https://example.com/x'");
    expect(extract(src)).toEqual(['./a.js']);
  });

  it('preserves offsets so positions stay accurate', () => {
    const src = `import a from './a.js'; // trailing\nimport b from './b.js';`;
    expect(blankComments(src)).toHaveLength(src.length);
  });

  it('blanks block comments without eating newlines', () => {
    const src = `/* import evil from './evil.js';\n   more */\nimport ok from './ok.js';`;
    expect(extract(src)).toEqual(['./ok.js']);
    expect(blankComments(src).split('\n')).toHaveLength(3);
  });
});

describe('tsJsPack.extractSpecifiers', () => {
  it('finds every import form', () => {
    const src = `
      import a from './a.js';
      import { b } from "./b.js";
      import type { T } from './types.js';
      import './side-effect.js';
      import * as ns from './ns.js';
      export { c } from './c.js';
      export * from './star.js';
      export * as agg from './agg.js';
      const d = await import('./dynamic.js');
      const e = require('./cjs.cjs');
    `;
    expect(extract(src).sort()).toEqual(
      [
        './a.js',
        './b.js',
        './types.js',
        './side-effect.js',
        './ns.js',
        './c.js',
        './star.js',
        './agg.js',
        './dynamic.js',
        './cjs.cjs',
      ].sort(),
    );
  });

  it('handles multi-line import clauses', () => {
    const src = `import {\n  one,\n  two,\n} from './multi.js';`;
    expect(extract(src)).toEqual(['./multi.js']);
  });

  it('does not mistake import.meta for a dynamic import', () => {
    expect(extract(`import a from './a.js';\nconst u = import.meta.url;`)).toEqual(['./a.js']);
  });

  it('ignores imports that only appear inside comments', () => {
    expect(extract(`// import gone from './gone.js';\nimport real from './real.js';`)).toEqual([
      './real.js',
    ]);
  });

  it('does not read the word "import" ending a sentence in a string as an import', () => {
    // Regression: this exact shape appears in this repo's own tests. The
    // closing quote was read as the start of a specifier, inventing an edge to
    // whatever text ran up to the next quote.
    const src = `it('does not mistake import.meta for a dynamic import', () => {\n  ok();\n});`;
    expect(extract(src)).toEqual([]);
  });

  it('never lets a specifier run past the end of its line', () => {
    // Regression from a real project: a data file held a code sample in a
    // template literal. The specifier ran past its closing quote and captured
    // a newline plus a block of JSX as if it were a module name.
    const src = [
      'export const demo = `',
      "import { Counter } from '@/components/Counter",
      '',
      'export function CounterDemo() {',
      '  return <Counter value={123} />;',
      '}`;',
    ].join('\n');
    for (const spec of extract(src)) {
      expect(spec).not.toContain('\n');
    }
  });

  it('ignores an import mentioned mid-line inside prose', () => {
    expect(extract(`const msg = "use import 'x' at the top";`)).toEqual([]);
  });

  it('deduplicates a specifier imported twice in one file', () => {
    expect(extract(`import a from './a.js';\nconst b = require('./a.js');`)).toEqual(['./a.js']);
  });
});
