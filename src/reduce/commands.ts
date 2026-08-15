import type { ToolingFacts } from '../types.js';
import type { CommandFact } from './types.js';

/**
 * Script names npm itself gives meaning to, plus the handful whose name is a
 * convention strong enough to be evidence on its own.
 *
 * Matching is exact. Deciding that a script called `compile:prod` is "the
 * build" would be a judgement, and judgements are stage 3's job — this stage
 * only reports what is written down.
 */
const KNOWN_SCRIPTS: Record<string, string> = {
  build: 'build',
  test: 'test',
  lint: 'lint',
  start: 'start',
  dev: 'dev',
  typecheck: 'typecheck',
};

const MAX_CI_COMMANDS = 40;

/**
 * Collect the commands that build, test and run the project.
 *
 * Every entry carries where it came from. CI commands are the strongest
 * evidence available: a README goes stale and a script can be aspirational,
 * but a command in a workflow demonstrably ran.
 */
export function deriveCommands(tooling: ToolingFacts): CommandFact[] {
  const commands: CommandFact[] = [];
  const seen = new Set<string>();

  const add = (kind: string, command: string, evidence: string) => {
    const trimmed = command.trim();
    if (!trimmed) return;
    const key = `${kind}\0${trimmed}`;
    if (seen.has(key)) return;
    seen.add(key);
    commands.push({ kind, command: trimmed, evidence });
  };

  const root = tooling.packages.find((p) => p.path === 'package.json') ?? tooling.packages[0];
  if (root) {
    const runner = runnerFor(root.packageManager);
    for (const [name, body] of Object.entries(root.scripts)) {
      const kind = KNOWN_SCRIPTS[name];
      if (!kind) continue;
      add(kind, `${runner} ${name}`, `${root.path} scripts.${name} = ${body}`);
    }
  }

  let ciCount = 0;
  for (const workflow of tooling.workflows) {
    for (const job of workflow.jobs) {
      for (const step of job.steps) {
        if (step.run === null) continue;
        for (const line of step.run.split('\n').map((l) => l.trim())) {
          if (!line || line.startsWith('#')) continue;
          if (ciCount >= MAX_CI_COMMANDS) break;
          ciCount++;
          add('ci', line, `${workflow.path} job ${job.id}`);
        }
      }
    }
  }

  return commands;
}

/** `packageManager: "pnpm@9.1.0"` means pnpm runs the scripts, not npm. */
function runnerFor(packageManager: string | null): string {
  if (!packageManager) return 'npm run';
  const name = packageManager.split('@')[0];
  if (name === 'pnpm') return 'pnpm';
  if (name === 'yarn') return 'yarn';
  if (name === 'bun') return 'bun run';
  return 'npm run';
}
