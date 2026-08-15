import { describe, expect, it } from 'vitest';
import { parseWorkflow } from '../src/collect/ci.js';

const workflow = `
name: CI
on:
  push:
    branches: [main]
  pull_request:
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
      - name: Test
        run: |
          npm run build
          npm test
  lint:
    runs-on: [self-hosted, linux]
    steps:
      - run: npm run lint
`;

describe('parseWorkflow', () => {
  it('reads name, triggers and jobs', () => {
    const { workflow: wf } = parseWorkflow(workflow, '.github/workflows/ci.yml');
    expect(wf).toMatchObject({
      path: '.github/workflows/ci.yml',
      name: 'CI',
      triggers: ['push', 'pull_request'],
    });
    expect(wf!.jobs.map((j) => j.id)).toEqual(['test', 'lint']);
  });

  it('keeps multi-line run blocks whole', () => {
    const { workflow: wf } = parseWorkflow(workflow, '.github/workflows/ci.yml');
    const runs = wf!.jobs[0]!.steps.filter((s) => s.run !== null).map((s) => s.run);
    expect(runs).toEqual(['npm ci', 'npm run build\nnpm test\n']);
  });

  it('separates action steps from shell steps', () => {
    const { workflow: wf } = parseWorkflow(workflow, '.github/workflows/ci.yml');
    expect(wf!.jobs[0]!.steps[0]).toEqual({
      name: null,
      uses: 'actions/checkout@v4',
      run: null,
    });
  });

  it('flattens an array runs-on', () => {
    const { workflow: wf } = parseWorkflow(workflow, '.github/workflows/ci.yml');
    expect(wf!.jobs[1]!.runsOn).toBe('self-hosted, linux');
  });

  it('still finds triggers when `on` was coerced to a boolean by a YAML 1.1 parser', () => {
    // YAML 1.1 reads a bare `on` as true. Workflows that have passed through
    // such a parser carry a `true` key, which would otherwise read as no triggers.
    const { workflow: wf } = parseWorkflow('name: X\ntrue:\n  push:\njobs: {}\n', 'w.yml');
    expect(wf!.triggers).toEqual(['push']);
  });

  it('reports malformed YAML instead of throwing', () => {
    const { workflow: wf, error } = parseWorkflow('a:\n  - b\n - c\n', 'w.yml');
    expect(wf).toBeNull();
    expect(error).toBeTruthy();
  });
});
