import { describe, expect, it } from 'vitest';
import {
  applyBlock,
  MalformedBlockError,
  readBlockSha,
  renderBlock,
} from '../src/write/block.js';

const block = renderBlock('generated body', 'abc123def456', '2026-08-15');

describe('applyBlock', () => {
  it('creates the file when there is none', () => {
    const result = applyBlock(null, block, 'CLAUDE.md');
    expect(result.outcome).toBe('created');
    expect(result.content).toContain('generated body');
  });

  it('appends without disturbing a hand-written file', () => {
    // The single most important property: this file belongs to the user and
    // may hold instructions worth more than anything generated here.
    const existing = '# My notes\n\nAlways run the linter before pushing.\n';
    const result = applyBlock(existing, block, 'CLAUDE.md');
    expect(result.outcome).toBe('appended');
    expect(result.content).toContain('Always run the linter before pushing.');
    expect(result.content).toContain('generated body');
  });

  it('replaces only the generated region on a second run', () => {
    const first = applyBlock('# Notes\n\nkeep me\n', block, 'CLAUDE.md').content;
    const second = renderBlock('different body', 'ffffffffffff', '2026-09-01');
    const result = applyBlock(first, second, 'CLAUDE.md');

    expect(result.outcome).toBe('replaced');
    expect(result.content).toContain('keep me');
    expect(result.content).toContain('different body');
    expect(result.content).not.toContain('generated body');
  });

  it('preserves text written after the block', () => {
    const existing = `before\n\n${block}\n\nafter\n`;
    const result = applyBlock(existing, renderBlock('new', 'aaa111bbb222', '2026-09-01'), 'CLAUDE.md');
    expect(result.content).toContain('before');
    expect(result.content).toContain('after');
  });

  it('reports no change when the block is identical', () => {
    const first = applyBlock(null, block, 'CLAUDE.md').content;
    expect(applyBlock(first, block, 'CLAUDE.md').outcome).toBe('unchanged');
  });

  it('refuses a file whose end marker is missing', () => {
    // Guessing where the block ends risks deleting the user's own text.
    const damaged = '# Notes\n<!-- groundtruth:begin sha=abc -->\nhalf a block\n';
    expect(() => applyBlock(damaged, block, 'CLAUDE.md')).toThrow(MalformedBlockError);
  });

  it('refuses a file whose begin marker is missing', () => {
    const damaged = '# Notes\nstray\n<!-- groundtruth:end -->\n';
    expect(() => applyBlock(damaged, block, 'CLAUDE.md')).toThrow(MalformedBlockError);
  });

  it('refuses markers in the wrong order', () => {
    const damaged = '<!-- groundtruth:end -->\n<!-- groundtruth:begin sha=abc -->\n';
    expect(() => applyBlock(damaged, block, 'CLAUDE.md')).toThrow(MalformedBlockError);
  });

  it('refuses a file containing two blocks', () => {
    const doubled = `${block}\n\n${block}\n`;
    expect(() => applyBlock(doubled, block, 'CLAUDE.md')).toThrow(MalformedBlockError);
  });
});

describe('readBlockSha', () => {
  it('recovers the commit a block was generated from', () => {
    expect(readBlockSha(block)).toBe('abc123def456');
  });

  it('returns null when there is no block', () => {
    expect(readBlockSha('# Just notes\n')).toBeNull();
  });
});
