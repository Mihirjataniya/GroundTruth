import { describe, expect, it } from 'vitest';
import { buildPlan, renderPlan } from '../src/plan/index.js';
import type { FileMetrics, ReducedRepo } from '../src/reduce/types.js';

function file(over: Partial<FileMetrics> & { path: string }): FileMetrics {
  return {
    ext: '.ts',
    bytes: 100,
    commits: 1,
    linesAdded: 0,
    linesDeleted: 0,
    authors: 1,
    lastChangedAt: '2026-01-01',
    firstChangedAt: '2026-01-01',
    fanIn: 0,
    fanOut: 0,
    churnPct: 0,
    fanInPct: 0,
    quadrant: 'periphery',
    ...over,
  };
}

function repo(over: Partial<ReducedRepo> = {}): ReducedRepo {
  return {
    schemaVersion: 1,
    stamp: {
      head: 'abc123def4567',
      branch: 'main',
      dirty: false,
      headDate: '2026-08-16T00:00:00Z',
      toolVersion: '0.0.1',
    },
    overview: {
      name: 'demo',
      version: '1.0.0',
      packages: [{ path: 'package.json', name: 'demo', version: '1.0.0' }],
      trackedFiles: 3,
      commitsAnalysed: 20,
      firstCommitAt: '2026-01-01',
      lastCommitAt: '2026-08-01',
      languages: [{ ext: '.ts', files: 3, bytes: 300 }],
      quadrantCounts: { 'hot-core': 0, bedrock: 1, 'active-edge': 1, periphery: 1 },
    },
    commands: [
      { kind: 'test', command: 'npm run test', directory: '', evidence: 'package.json scripts.test' },
    ],
    entryPoints: [],
    modules: [],
    moduleEdges: [],
    docs: [],
    files: [
      file({ path: 'src/core.ts', fanIn: 9, fanOut: 2, commits: 3 }),
      file({ path: 'src/edge.ts', fanIn: 1, fanOut: 4, commits: 12 }),
    ],
    coChange: [],
    externals: [],
    gaps: [],
    ...over,
  };
}

describe('buildPlan', () => {
  it('always produces both deliverables, human document before agent brief', () => {
    // Two readers, two budgets: the orientation is read once by a person, the
    // brief is loaded into every future session. The brief comes last because
    // it condenses the document.
    const outputs = buildPlan(repo()).phases.map((p) => p.output);
    expect(outputs).toContain('ORIENTATION.md');
    expect(outputs[outputs.length - 1]).toBe('.groundtruth/brief.md');
    expect(outputs.indexOf('ORIENTATION.md')).toBeLessThan(outputs.length - 1);
  });

  it('tells the agent the brief is loaded into every session', () => {
    const brief = buildPlan(repo()).phases.find((p) => p.id === '06-brief')!;
    const text = [...brief.instructions, brief.rationale].join('\n');
    expect(text).toContain('every future agent session');
    expect(text).toContain('400 words');
  });

  it('gives every phase its own findings file', () => {
    const outputs = buildPlan(repo()).phases.map((p) => p.output);
    expect(new Set(outputs).size).toBe(outputs.length);
  });

  it('drops phases that have nothing to work from', () => {
    // A plan that asks an agent to investigate nothing wastes its time and
    // teaches it to skim whatever comes next.
    const ids = buildPlan(repo({ coChange: [], gaps: [] })).phases.map((p) => p.id);
    expect(ids).not.toContain('02-features');
    expect(ids).not.toContain('04-gaps');
  });

  it('includes a feature phase when files co-change', () => {
    const plan = buildPlan(
      repo({ coChange: [{ files: ['src/core.ts', 'src/edge.ts'], strength: 0.9, commits: 8 }] }),
    );
    expect(plan.phases.map((p) => p.id)).toContain('02-features');
  });

  it('keeps lockfiles off the reading shortlist', () => {
    // They top every churn ranking and are thousands of generated lines.
    const plan = buildPlan(
      repo({
        files: [
          file({ path: 'package-lock.json', ext: '.json', fanIn: null, fanOut: null, commits: 99 }),
          file({ path: 'src/core.ts', fanIn: 9, fanOut: 2, commits: 3 }),
        ],
      }),
    );
    const core = plan.phases.find((p) => p.id === '01-core')!;
    expect(core.evidence.join('\n')).not.toContain('package-lock.json');
    expect(core.evidence.join('\n')).toContain('src/core.ts');
  });

  it('keeps lockfiles out of feature groups but says they were there', () => {
    const plan = buildPlan(
      repo({
        coChange: [
          {
            files: ['package-lock.json', 'src/core.ts', 'src/edge.ts'],
            strength: 0.9,
            commits: 8,
          },
        ],
      }),
    );
    const features = plan.phases.find((p) => p.id === '02-features')!;
    const text = features.evidence.join('\n');
    expect(text).not.toContain('`package-lock.json`');
    expect(text).toContain('1 generated file not worth reading');
  });

  it('drops a group that is only generated files', () => {
    const plan = buildPlan(
      repo({
        coChange: [
          { files: ['package-lock.json', 'yarn.lock'], strength: 0.9, commits: 8 },
        ],
      }),
    );
    expect(plan.phases.map((p) => p.id)).not.toContain('02-features');
  });

  it('leaves out gaps that describe the tool rather than the repository', () => {
    // "The crossing was withheld because churn had no spread" gives an agent
    // nothing to investigate — it is a fact about the analysis, not the code.
    const plan = buildPlan(
      repo({
        gaps: [
          { kind: 'reach-not-severity', detail: 'Import counts measure reach.' },
          { kind: 'manifest-unsupported', detail: 'pyproject.toml was not parsed.' },
        ],
      }),
    );
    const gapPhase = plan.phases.find((p) => p.id === '04-gaps')!;
    expect(gapPhase.evidence.join('\n')).toContain('pyproject.toml');
    expect(gapPhase.evidence.join('\n')).not.toContain('reach-not-severity');
  });
});

describe('renderPlan', () => {
  it('tells the agent to skip phases already done', () => {
    const markdown = renderPlan(buildPlan(repo()));
    expect(markdown).toContain('already exists');
  });

  it('states that the shortlist is ordered by reach, not importance', () => {
    // The claim the tool cannot support, and the mistake it must not invite.
    const markdown = renderPlan(buildPlan(repo()));
    expect(markdown).toContain('not how much it matters');
  });

  it('stamps the commit the plan was derived from', () => {
    expect(renderPlan(buildPlan(repo()))).toContain('abc123def456');
  });
});
