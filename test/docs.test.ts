import { describe, expect, it } from 'vitest';
import { summariseDocs } from '../src/reduce/docs.js';
import type { FileMetrics } from '../src/reduce/types.js';
import type { CollectResult } from '../src/types.js';

function collected(paths: string[], commitTimes: number[] = []): CollectResult {
  return {
    schemaVersion: 1,
    collectedAt: '2026-08-16T00:00:00Z',
    repo: { root: '/r', head: 'abc', branch: 'main', shallow: false, dirty: false, headDate: null },
    files: paths.map((p) => ({ path: p, ext: p.includes('.') ? `.${p.split('.').pop()}` : '', bytes: 1000 })),
    untrackedDocs: [],
    tooling: { packages: [], pythonPackages: [], workflows: [], unparsed: [] },
    imports: {
      packs: [],
      scannedFiles: 0,
      unclaimedFiles: 0,
      edges: [],
      externals: [],
      unresolved: [],
      resolvedRatio: 1,
    },
    commits: commitTimes.map((at, i) => ({
      sha: `c${i}`,
      at,
      authorEmail: 'a@x.com',
      subject: 's',
      files: [],
    })),
    renames: [],
    gaps: [],
  };
}

function metric(path: string, lastChangedAt: string | null): FileMetrics {
  return {
    path,
    ext: '.md',
    bytes: 1000,
    commits: 1,
    linesAdded: 0,
    linesDeleted: 0,
    authors: 1,
    lastChangedAt,
    firstChangedAt: lastChangedAt,
    fanIn: null,
    fanOut: null,
    churnPct: 0,
    fanInPct: null,
    quadrant: null,
  };
}

const DAY = 86_400;
const JAN_1 = Date.parse('2026-01-01T12:00:00Z') / 1000;

describe('summariseDocs', () => {
  it('finds markdown documentation', () => {
    const docs = summariseDocs(collected(['README.md', 'src/app.ts']), []);
    expect(docs.map((d) => d.path)).toEqual(['README.md']);
  });

  it('excludes configuration that merely has a .txt extension', () => {
    // robots.txt is read by a crawler, not by someone learning the project.
    const docs = summariseDocs(collected(['public/robots.txt', 'CHANGELOG.txt']), []);
    expect(docs.map((d) => d.path)).toEqual(['CHANGELOG.txt']);
  });

  it('excludes scratch and template directories', () => {
    // One real repository kept a chat transcript under `__design_temp/`.
    // Sending an agent to read it costs context and teaches it that the list
    // is not worth trusting.
    const docs = summariseDocs(
      collected([
        'README.md',
        '__design_temp/ui/README.md',
        '__design_temp/ui/chats/chat1.md',
        'node_modules/pkg/README.md',
        'templates/starter.md',
      ]),
      [],
    );
    expect(docs.map((d) => d.path)).toEqual(['README.md']);
  });

  it('excludes its own output', () => {
    // Circular otherwise: an agent handed last run's conclusions as if they
    // were independent documentation takes its own output as corroboration,
    // and an error written once hardens on every subsequent run.
    const docs = summariseDocs(
      collected(['README.md', 'ORIENTATION.md', 'CLAUDE.md', 'AGENTS.md']),
      [],
    );
    expect(docs.map((d) => d.path)).toEqual(['README.md']);
  });

  it('finds documentation git cannot see', () => {
    // One repository's entire operations manual was a gitignored DEPLOYMENT.md.
    // Tracked-files-only is right for source and exactly wrong for docs.
    const base = collected(['README.md']);
    const docs = summariseDocs(
      { ...base, untrackedDocs: [{ path: 'DEPLOYMENT.md', ext: '.md', bytes: 14000 }] },
      [],
    );
    const deployment = docs.find((d) => d.path === 'DEPLOYMENT.md')!;
    expect(deployment.tracked).toBe(false);
    // No history means no drift can be computed; zero would claim it is current.
    expect(deployment.commitsSince).toBeNull();
  });

  it('ranks top-level conventional documents first', () => {
    const docs = summariseDocs(
      collected(['docs/deep/notes.md', 'ARCHITECTURE.md', 'src/module/notes.md']),
      [],
    );
    expect(docs[0]!.path).toBe('ARCHITECTURE.md');
  });

  it('counts how far the code moved since a document was last edited', () => {
    // The signal that decides whether to trust a document: nothing fails when
    // a README goes stale, so the drift has to be measured.
    const times = [JAN_1, JAN_1 + DAY, JAN_1 + 2 * DAY, JAN_1 + 3 * DAY];
    const docs = summariseDocs(collected(['README.md'], times), [
      metric('README.md', '2026-01-01'),
    ]);
    expect(docs[0]!.commitsSince).toBe(3);
  });

  it('reports no drift for a document edited alongside the latest commit', () => {
    const times = [JAN_1, JAN_1 + DAY];
    const docs = summariseDocs(collected(['README.md'], times), [
      metric('README.md', '2026-01-02'),
    ]);
    expect(docs[0]!.commitsSince).toBe(0);
  });

  it('marks conventional and top-level status for the caller to explain', () => {
    const docs = summariseDocs(collected(['README.md', 'guides/style.md']), []);
    expect(docs.find((d) => d.path === 'README.md')).toMatchObject({
      topLevel: true,
      conventional: true,
    });
    expect(docs.find((d) => d.path === 'guides/style.md')).toMatchObject({
      topLevel: false,
      conventional: false,
    });
  });
});
