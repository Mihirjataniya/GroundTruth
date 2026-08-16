import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installSkill, portableInstruction, renderSkill, skillDirectory } from '../src/skill/index.js';

const homes: string[] = [];
function scratchHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), 'gt-home-'));
  homes.push(home);
  return home;
}
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

describe('installSkill', () => {
  it('installs at the user level, not per project', () => {
    // The tool is for repositories you have never seen; requiring a per-repo
    // install would mean setting it up inside the codebase you don't
    // understand yet.
    const home = scratchHome();
    expect(skillDirectory(home)).toBe(path.join(home, '.claude', 'skills', 'groundtruth'));
    const result = installSkill('npx groundtruth', home);
    expect(result.outcome).toBe('created');
    expect(readFileSync(result.path, 'utf8')).toContain('name: groundtruth');
  });

  it('is idempotent', () => {
    const home = scratchHome();
    installSkill('npx groundtruth', home);
    expect(installSkill('npx groundtruth', home).outcome).toBe('unchanged');
  });

  it('rewrites when the command changes', () => {
    const home = scratchHome();
    installSkill('npx groundtruth', home);
    const second = installSkill('node /somewhere/cli.js', home);
    expect(second.outcome).toBe('replaced');
    expect(readFileSync(second.path, 'utf8')).toContain('node /somewhere/cli.js onboard');
  });
});

describe('renderSkill', () => {
  it('bakes in the command it should invoke', () => {
    // A skill whose first instruction fails teaches the agent to improvise,
    // which is the opposite of what this tool is for.
    expect(renderSkill('node ./dist/cli.js')).toContain('node ./dist/cli.js onboard');
  });

  it('tells the agent the facts are structural, never meaning', () => {
    const body = renderSkill('npx groundtruth');
    expect(body).toContain('structural only');
    expect(body).toContain('auth store or a shared icon component');
  });

  it('tells the agent not to fill gaps with guesses', () => {
    expect(renderSkill('npx groundtruth')).toContain('Never fill a gap with a plausible guess');
  });

  it('states that the tool calls no model', () => {
    expect(renderSkill('npx groundtruth')).toContain('never calls a model');
  });

  it('tells the agent to resume rather than restart', () => {
    expect(renderSkill('npx groundtruth')).toContain('skip that phase');
  });
});

describe('portableInstruction', () => {
  it('is a single line any agent can act on', () => {
    const line = portableInstruction('.groundtruth/plan.md');
    expect(line).toContain('.groundtruth/plan.md');
    expect(line.split('\n')).toHaveLength(1);
  });
});
