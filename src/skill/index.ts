import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { renderSkill } from './template.js';

export { renderSkill, SKILL_DESCRIPTION } from './template.js';
export type { RenderSkillOptions } from './template.js';

export const SKILL_NAME = 'groundtruth';

export type AgentId = 'claude' | 'codex' | 'cursor';

export interface AgentSpec {
  id: AgentId;
  /** Human-readable name for CLI output. */
  label: string;
  /** Path to the installed file, relative to the user's home directory. */
  file: string[];
  /** Whether this agent reads YAML frontmatter. */
  frontmatter: boolean;
  /** How the user triggers it once installed. */
  trigger: string;
}

/**
 * Where each agent looks for a user-level command.
 *
 * User-level rather than per-project on purpose: the tool is for repositories
 * you have never seen, so requiring a per-repo install would mean setting it
 * up inside the codebase you do not understand yet.
 *
 * Data, like the target presets. The installer does not know which agent it is
 * writing for beyond the path and whether to emit frontmatter.
 */
export const AGENTS: Record<AgentId, AgentSpec> = {
  claude: {
    id: 'claude',
    label: 'Claude Code',
    file: ['.claude', 'skills', SKILL_NAME, 'SKILL.md'],
    frontmatter: true,
    trigger: '/groundtruth onboard',
  },
  codex: {
    id: 'codex',
    label: 'Codex CLI',
    file: ['.codex', 'prompts', `${SKILL_NAME}.md`],
    frontmatter: false,
    trigger: '/groundtruth',
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    file: ['.cursor', 'commands', `${SKILL_NAME}.md`],
    frontmatter: false,
    trigger: '/groundtruth',
  },
};

export const AGENT_IDS = Object.keys(AGENTS) as AgentId[];

export class UnknownAgentError extends Error {
  constructor(public readonly agent: string) {
    super(`Unknown agent "${agent}". Known agents: ${AGENT_IDS.join(', ')}.`);
    this.name = 'UnknownAgentError';
  }
}

export interface InstallResult {
  path: string;
  outcome: 'created' | 'replaced' | 'unchanged';
  command: string;
  agent: AgentId;
  label: string;
  trigger: string;
}

/** Absolute path to an agent's installed command file. */
export function agentFile(agent: AgentId, home = homedir()): string {
  return path.join(home, ...AGENTS[agent].file);
}

/**
 * Where Claude Code looks for user-level skills.
 *
 * Kept for callers that predate multi-agent installation.
 */
export function skillDirectory(home = homedir()): string {
  return path.dirname(agentFile('claude', home));
}

/**
 * Install the command for one agent.
 *
 * The command the skill invokes is baked in rather than assumed. A published
 * install can rely on `npx groundtruth`, but a local checkout cannot — and a
 * skill whose very first instruction fails teaches the agent to improvise,
 * which is the opposite of what this tool is for.
 */
export function installAgent(agent: AgentId, command: string, home = homedir()): InstallResult {
  const spec = AGENTS[agent];
  if (!spec) throw new UnknownAgentError(agent);

  const file = agentFile(agent, home);
  const content = renderSkill(command, { frontmatter: spec.frontmatter });

  const existing = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const outcome: InstallResult['outcome'] =
    existing === null ? 'created' : existing === content ? 'unchanged' : 'replaced';

  if (outcome !== 'unchanged') {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }

  return { path: file, outcome, command, agent, label: spec.label, trigger: spec.trigger };
}

/**
 * Install for several agents at once.
 *
 * Installing for an agent the user does not have costs one small file in a
 * directory that tool would have created anyway, and saves them discovering
 * later that the trigger only ever worked in one place.
 */
export function installAgents(
  command: string,
  agents: AgentId[] = AGENT_IDS,
  home = homedir(),
): InstallResult[] {
  return agents.map((agent) => installAgent(agent, command, home));
}

/** Parse a comma-separated `--agents` list, refusing names that are not known. */
export function parseAgents(value: string | undefined): AgentId[] {
  if (!value) return AGENT_IDS;
  const names = value
    .split(',')
    .map((n) => n.trim().toLowerCase())
    .filter(Boolean);
  if (!names.length) return AGENT_IDS;

  return names.map((name) => {
    if (!(name in AGENTS)) throw new UnknownAgentError(name);
    return name as AgentId;
  });
}

/** Install for Claude Code only. The original single-agent entry point. */
export function installSkill(command: string, home = homedir()): InstallResult {
  return installAgent('claude', command, home);
}

/**
 * The line a user hands to an agent that has no skill support.
 *
 * The portable path: every agent accepts an instruction in a message, so this
 * works in Windsurf, Copilot, or anything else, at the cost of one extra step.
 */
export function portableInstruction(planPath: string): string {
  return `Read ${planPath} and carry out every phase in it, in order, without stopping to ask.`;
}
