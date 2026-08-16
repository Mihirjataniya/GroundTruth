import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { renderSkill } from './template.js';

export { renderSkill } from './template.js';

export const SKILL_NAME = 'groundtruth';

export interface InstallResult {
  path: string;
  outcome: 'created' | 'replaced' | 'unchanged';
  command: string;
}

/**
 * Where an agent looks for user-level skills.
 *
 * User-level rather than per-project on purpose: the tool is for repositories
 * you have never seen, so requiring a per-repo install would mean setting it
 * up inside the codebase you do not understand yet.
 */
export function skillDirectory(home = homedir()): string {
  return path.join(home, '.claude', 'skills', SKILL_NAME);
}

/**
 * Install the skill so a trigger works in any repository on this machine.
 *
 * The command the skill invokes is baked in rather than assumed. A published
 * install can rely on `npx groundtruth`, but a local checkout cannot — and a
 * skill whose very first instruction fails teaches the agent to improvise,
 * which is the opposite of what this tool is for.
 */
export function installSkill(command: string, home = homedir()): InstallResult {
  const dir = skillDirectory(home);
  const file = path.join(dir, 'SKILL.md');
  const content = renderSkill(command);

  const existing = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const outcome: InstallResult['outcome'] =
    existing === null ? 'created' : existing === content ? 'unchanged' : 'replaced';

  if (outcome !== 'unchanged') {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, content, 'utf8');
  }

  return { path: file, outcome, command };
}

/**
 * The line a user hands to an agent that has no skill support.
 *
 * The portable path: every agent accepts an instruction in a message, so this
 * works in Codex, Cursor, or anything else, at the cost of one extra step.
 */
export function portableInstruction(planPath: string): string {
  return `Read ${planPath} and carry out every phase in it, in order, without stopping to ask.`;
}
