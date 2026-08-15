/**
 * Blank out comments so import patterns cannot match inside them.
 *
 * Done with a character scanner rather than a regex because a regex cannot
 * tell `// comment` from the `//` inside `'https://example.com'`, and would
 * silently delete the rest of a line containing a URL — taking real imports
 * with it.
 *
 * Comments are replaced with spaces rather than removed, so every byte keeps
 * its original offset and anything reported by position stays accurate.
 */
export function blankComments(source: string): string {
  const out = source.split('');
  const n = source.length;
  let i = 0;

  while (i < n) {
    const c = source[i]!;
    const next = source[i + 1];

    // String and template literals are copied through untouched: a `//` or
    // `/*` inside one is data, not a comment.
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      i++;
      while (i < n) {
        const ch = source[i]!;
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) {
          i++;
          break;
        }
        // An unterminated single-quoted string would otherwise swallow the
        // rest of the file; newlines end them in practice.
        if (ch === '\n' && quote !== '`') break;
        i++;
      }
      continue;
    }

    if (c === '/' && next === '/') {
      while (i < n && source[i] !== '\n') out[i++] = ' ';
      continue;
    }

    if (c === '/' && next === '*') {
      out[i++] = ' ';
      out[i++] = ' ';
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        // Newlines are preserved so line numbers survive.
        if (source[i] !== '\n') out[i] = ' ';
        i++;
      }
      if (i < n) {
        out[i++] = ' ';
        out[i++] = ' ';
      }
      continue;
    }

    i++;
  }

  return out.join('');
}
