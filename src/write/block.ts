export const BEGIN_PREFIX = '<!-- groundtruth:begin';
export const END_MARKER = '<!-- groundtruth:end -->';

export type BlockOutcome = 'created' | 'appended' | 'replaced' | 'unchanged';

export interface BlockResult {
  content: string;
  outcome: BlockOutcome;
}

export class MalformedBlockError extends Error {
  constructor(public readonly file: string, detail: string) {
    super(`Refusing to write ${file}: ${detail}`);
    this.name = 'MalformedBlockError';
  }
}

/**
 * Build the delimited block that groundtruth owns inside a shared file.
 *
 * The SHA is carried in the opening marker so staleness can be detected later
 * without parsing the body.
 */
export function renderBlock(body: string, sha: string, generatedAt: string): string {
  return [
    `${BEGIN_PREFIX} sha=${sha} generated=${generatedAt} -->`,
    '<!-- Everything between these markers is generated. Edits here are overwritten. -->',
    '',
    body.trim(),
    '',
    END_MARKER,
  ].join('\n');
}

/**
 * Place the block into a file, touching nothing else.
 *
 * The file belongs to the user. It may hold hand-written instructions worth
 * more than anything generated here, so the only region ever modified is the
 * one between the markers. A file with no markers is appended to, never
 * replaced, and a file whose markers are damaged is refused outright rather
 * than guessed at — losing someone's notes is not an acceptable failure mode.
 *
 * `header` applies only when the file is being created. Some agents decide
 * whether to load a rules file by reading its frontmatter, so a file that
 * contained nothing but a generated block would never be read at all. It is
 * never added to a file that already exists, whose top belongs to its author.
 */
export function applyBlock(
  existing: string | null,
  block: string,
  file: string,
  header?: string,
): BlockResult {
  if (existing === null) {
    const prefix = header ? `${header.trimEnd()}\n\n` : '';
    return { content: `${prefix}${block}\n`, outcome: 'created' };
  }

  const begin = existing.indexOf(BEGIN_PREFIX);
  const end = existing.indexOf(END_MARKER);

  if (begin === -1 && end === -1) {
    const separator = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
    return { content: `${existing}${separator}${block}\n`, outcome: 'appended' };
  }

  if (begin === -1 || end === -1) {
    throw new MalformedBlockError(
      file,
      begin === -1
        ? 'it contains a groundtruth end marker with no begin marker'
        : 'it contains a groundtruth begin marker with no end marker',
    );
  }

  if (end < begin) {
    throw new MalformedBlockError(file, 'its groundtruth markers are in the wrong order');
  }

  if (existing.indexOf(BEGIN_PREFIX, begin + 1) !== -1) {
    throw new MalformedBlockError(file, 'it contains more than one groundtruth block');
  }

  const before = existing.slice(0, begin);
  const after = existing.slice(end + END_MARKER.length);
  const content = `${before}${block}${after}`;

  return { content, outcome: content === existing ? 'unchanged' : 'replaced' };
}

/** Read the SHA recorded in a file's block, if it has one. */
export function readBlockSha(content: string): string | null {
  const match = /<!-- groundtruth:begin sha=([0-9a-f]+)/.exec(content);
  return match?.[1] ?? null;
}
