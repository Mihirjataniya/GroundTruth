import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readBrief, stampBrief, BRIEF_FILE } from '../src/write/index.js';
import { renderAgentBlock } from '../src/write/markdown.js';
import type { ReducedRepo } from '../src/reduce/types.js';

const dirs: string[] = [];
function scratch(brief?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'gt-brief-'));
  dirs.push(dir);
  if (brief !== undefined) {
    mkdirSync(path.join(dir, '.groundtruth'), { recursive: true });
    writeFileSync(path.join(dir, BRIEF_FILE), brief, 'utf8');
  }
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const reduced: ReducedRepo = {
  schemaVersion: 1,
  stamp: { head: 'aaa111bbb222', branch: 'main', dirty: false, headDate: null, toolVersion: '0.0.1' },
  overview: {
    name: 'demo',
    version: '1.0.0',
    packages: [{ path: 'package.json', name: 'demo', version: '1.0.0' }],
    trackedFiles: 1,
    commitsAnalysed: 5,
    firstCommitAt: null,
    lastCommitAt: null,
    languages: [{ ext: '.ts', files: 1, bytes: 10 }],
    quadrantCounts: { 'hot-core': 0, bedrock: 0, 'active-edge': 0, periphery: 0 },
  },
  commands: [],
  modules: [],
  moduleEdges: [],
  docs: [],
  entryPoints: [],
  files: [],
  coChange: [],
  externals: [],
  gaps: [],
};

describe('readBrief', () => {
  it('returns null when no investigation has run', () => {
    expect(readBrief(scratch(), 'aaa111bbb222')).toBeNull();
  });

  it('reads a brief and strips its stamp from the body', () => {
    const root = scratch('<!-- groundtruth:brief sha=aaa111bbb222 -->\nConfig holds every credential.');
    const brief = readBrief(root, 'aaa111bbb222')!;
    expect(brief.markdown).toBe('Config holds every credential.');
    expect(brief.stale).toBe(false);
  });

  it('marks a brief stale once the repository moves past it', () => {
    // Presenting a stale conclusion as current is the one way this file
    // becomes worse than having no brief at all.
    const root = scratch('<!-- groundtruth:brief sha=oldsha123456 -->\nConfig holds every credential.');
    expect(readBrief(root, 'aaa111bbb222')!.stale).toBe(true);
  });

  it('treats an unstamped brief as current rather than discarding it', () => {
    const root = scratch('Written by hand, no stamp.');
    const brief = readBrief(root, 'aaa111bbb222')!;
    expect(brief.stale).toBe(false);
    expect(brief.markdown).toBe('Written by hand, no stamp.');
  });
});

describe('stampBrief', () => {
  it('adds the commit the brief describes', () => {
    const root = scratch('Config holds every credential.');
    expect(stampBrief(root, 'aaa111bbb222')).toBe(true);
    expect(readFileSync(path.join(root, BRIEF_FILE), 'utf8')).toContain(
      '<!-- groundtruth:brief sha=aaa111bbb222 -->',
    );
  });

  it('never re-stamps an existing brief', () => {
    // Re-stamping would mark a months-old brief as current on every sync,
    // destroying the one signal that says its conclusions predate the code.
    const root = scratch('<!-- groundtruth:brief sha=oldsha123456 -->\nBody.');
    expect(stampBrief(root, 'aaa111bbb222')).toBe(false);
    const raw = readFileSync(path.join(root, BRIEF_FILE), 'utf8');
    expect(raw).toContain('oldsha123456');
    expect(raw.match(/groundtruth:brief/g)).toHaveLength(1);
  });

  it('leaves a stamped brief detectable as stale after a sync', () => {
    const root = scratch('<!-- groundtruth:brief sha=oldsha123456 -->\nBody.');
    stampBrief(root, 'aaa111bbb222');
    expect(readBrief(root, 'aaa111bbb222')!.stale).toBe(true);
  });

  it('does nothing when there is no brief', () => {
    expect(stampBrief(scratch(), 'aaa111bbb222')).toBe(false);
  });
});

describe('renderAgentBlock with a brief', () => {
  it('puts the brief before the measurements', () => {
    // An agent that reads nothing else should still get the part written by
    // something that actually read the code.
    const block = renderAgentBlock(reduced, {
      markdown: 'Config holds every credential.',
      head: 'aaa111bbb222',
      stale: false,
    });
    expect(block.indexOf('Config holds every credential.')).toBeLessThan(
      block.indexOf('Repository map'),
    );
  });

  it('separates conclusions from measurements', () => {
    const block = renderAgentBlock(reduced, {
      markdown: 'Config holds every credential.',
      head: 'aaa111bbb222',
      stale: false,
    });
    expect(block).toContain('conclusions from reading, not measurements');
  });

  it('warns loudly when the brief is stale', () => {
    const block = renderAgentBlock(reduced, {
      markdown: 'Config holds every credential.',
      head: 'oldsha123456',
      stale: true,
    });
    expect(block).toContain('the repository has moved on');
  });

  it('omits the section entirely when no investigation has run', () => {
    expect(renderAgentBlock(reduced, null)).not.toContain('previous investigation');
  });
});
