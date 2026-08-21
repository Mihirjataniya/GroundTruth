/**
 * Blank out Python comments and docstrings.
 *
 * Same purpose and same technique as the JavaScript scanner below, with the
 * one addition that matters: triple-quoted strings. A module docstring showing
 * how to use the module is the single most likely place in a Python file to
 * find import-shaped text that is not an import, and blanking only `#` would
 * record every example in every docstring as a real dependency.
 */
export function blankPythonComments(source: string): string {
  const out = source.split('');
  const n = source.length;
  let i = 0;

  while (i < n) {
    const c = source[i]!;

    // Triple-quoted strings first: a module or function docstring routinely
    // contains a usage example, and `import requests` inside one would
    // otherwise be recorded as a real dependency of the file.
    if (c === '"' || c === "'") {
      const triple = source.slice(i, i + 3);
      if (triple === '"""' || triple === "'''") {
        const close = source.indexOf(triple, i + 3);
        const end = close === -1 ? n : close + 3;
        for (let j = i; j < end; j++) if (out[j] !== '\n') out[j] = ' ';
        i = end;
        continue;
      }

      // Ordinary string: copied through untouched, so a `#` inside it is data.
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
        // An unterminated single-quoted string ends at the newline.
        if (ch === '\n') break;
        i++;
      }
      continue;
    }

    if (c === '#') {
      while (i < n && source[i] !== '\n') out[i++] = ' ';
      continue;
    }

    i++;
  }

  return out.join('');
}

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
