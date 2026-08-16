import path from 'node:path';
import type { PackageManifestFact, ToolingFacts } from '../types.js';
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
  worker: 'worker',
};

const MAX_CI_SCRIPTS = 20;
const MAX_PACKAGES_FOR_COMMANDS = 20;

/**
 * Collect the commands that build, test and run the project.
 *
 * Every package is read, not just the one at the root. A repository with
 * `client/` and `server/` beside each other has no root manifest at all, and
 * describing only whichever happened to sort first left half the project
 * undocumented — with nothing to say that half was missing.
 *
 * Every entry carries where it came from, and which directory it runs in.
 */
export function deriveCommands(tooling: ToolingFacts): CommandFact[] {
  const commands: CommandFact[] = [];
  const seen = new Set<string>();

  const add = (kind: string, command: string, directory: string, evidence: string) => {
    const trimmed = command.trim();
    if (!trimmed) return;
    const key = `${kind}\0${directory}\0${trimmed}`;
    if (seen.has(key)) return;
    seen.add(key);
    commands.push({ kind, command: trimmed, directory, evidence });
  };

  // Root first when one exists, then the rest by path, so ordering is stable.
  const packages = [...tooling.packages]
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, MAX_PACKAGES_FOR_COMMANDS);

  for (const pkg of packages) {
    const runner = runnerFor(pkg.packageManager);
    for (const [name, body] of Object.entries(pkg.scripts)) {
      const kind = KNOWN_SCRIPTS[name];
      if (!kind) continue;
      add(kind, `${runner} ${name}`, directoryOf(pkg), `${pkg.path} scripts.${name} = ${body}`);
    }
  }

  let ciCount = 0;
  for (const workflow of tooling.workflows) {
    for (const job of workflow.jobs) {
      for (const step of job.steps) {
        if (step.run === null || ciCount >= MAX_CI_SCRIPTS) continue;
        const script = cleanScript(step.run);
        if (!script) continue;
        ciCount++;
        add(
          'ci',
          script,
          '',
          `${workflow.path}${workflow.name ? ` ("${workflow.name}")` : ''} job ${job.id}` +
            `${step.name ? `, step "${step.name}"` : ''}`,
        );
      }
    }
  }

  return commands;
}

/**
 * Keep a `run:` block as the single script it is.
 *
 * Splitting on newlines turned one deploy script into a list of "commands"
 * including `set -euo pipefail`, a bare `EOF`, and lines ending in a backslash
 * continuation — none of which run on their own, all presented as though they
 * did. Comment-only lines are dropped; everything else is left intact,
 * including the line breaks that make it valid shell.
 */
export function cleanScript(run: string): string {
  const lines = run
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/\s+$/, ''));

  while (lines.length && lines[0]!.trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1]!.trim() === '') lines.pop();

  return lines.join('\n');
}

/** Repo-relative directory a package's scripts run in. '' means the repo root. */
function directoryOf(pkg: PackageManifestFact): string {
  const dir = path.posix.dirname(pkg.path);
  return dir === '.' ? '' : dir;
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
