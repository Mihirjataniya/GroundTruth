import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentFile,
  installAgents,
  installSkill,
  parseAgents,
  portableInstruction,
  renderSkill,
  skillDirectory,
  AGENT_IDS,
  UnknownAgentError,
} from '../src/skill/index.js';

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

describe('installAgents', () => {
  it('installs into each agent’s own command directory', () => {
    const home = scratchHome();
    const results = installAgents('npx groundtruth', ['claude', 'codex', 'cursor'], home);

    expect(results.map((r) => path.relative(home, r.path).replace(/\\/g, '/'))).toEqual([
      '.claude/skills/groundtruth/SKILL.md',
      '.codex/prompts/groundtruth.md',
      '.cursor/commands/groundtruth.md',
    ]);
    for (const result of results) {
      expect(result.outcome).toBe('created');
      expect(readFileSync(result.path, 'utf8')).toContain('npx groundtruth onboard');
    }
  });

  it('installs for every known agent by default', () => {
    const home = scratchHome();
    expect(installAgents('npx groundtruth', undefined, home).map((r) => r.agent)).toEqual(AGENT_IDS);
  });

  it('emits frontmatter only where the agent reads it', () => {
    // Claude selects a skill by its description. Codex and Cursor invoke by
    // filename and would read a stray YAML block as content.
    const home = scratchHome();
    installAgents('npx groundtruth', ['claude', 'codex'], home);

    expect(readFileSync(agentFile('claude', home), 'utf8').startsWith('---\nname: groundtruth')).toBe(
      true,
    );
    expect(readFileSync(agentFile('codex', home), 'utf8').startsWith('# groundtruth')).toBe(true);
  });

  it('gives every agent the same instructions', () => {
    const home = scratchHome();
    const [claude, codex] = installAgents('npx groundtruth', ['claude', 'codex'], home);
    const body = (file: string) => readFileSync(file, 'utf8').slice(readFileSync(file, 'utf8').indexOf('# groundtruth'));
    expect(body(codex!.path)).toBe(body(claude!.path));
  });
});

describe('parseAgents', () => {
  it('defaults to every agent', () => {
    expect(parseAgents(undefined)).toEqual(AGENT_IDS);
  });

  it('parses a comma-separated list', () => {
    expect(parseAgents('codex, cursor')).toEqual(['codex', 'cursor']);
  });

  it('refuses an unknown agent rather than silently skipping it', () => {
    expect(() => parseAgents('codex,cursed')).toThrow(UnknownAgentError);
  });
});

describe('portableInstruction', () => {
  it('is a single line any agent can act on', () => {
    const line = portableInstruction('.groundtruth/plan.md');
    expect(line).toContain('.groundtruth/plan.md');
    expect(line.split('\n')).toHaveLength(1);
  });
});
