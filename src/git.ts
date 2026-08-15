import { execa } from 'execa';

/** git log --numstat on a large repo produces a lot of text; give it room. */
const MAX_BUFFER = 512 * 1024 * 1024;

export class NotAGitRepoError extends Error {
  constructor(public readonly dir: string) {
    super(`Not a git repository (or no git binary on PATH): ${dir}`);
    this.name = 'NotAGitRepoError';
  }
}

/**
 * Run git and return stdout.
 *
 * `core.quotePath=false` keeps non-ASCII paths readable instead of arriving
 * as octal escapes, which would then have to be un-escaped everywhere a path
 * is compared.
 */
export async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execa('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    maxBuffer: MAX_BUFFER,
    stripFinalNewline: false,
    encoding: 'utf8',
  });
  return result.stdout;
}

/** Same as `git`, but returns null instead of throwing. For optional facts. */
export async function gitOrNull(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await git(cwd, args);
  } catch {
    return null;
  }
}

/** Absolute path to the repo root containing `dir`. Throws if there isn't one. */
export async function repoRoot(dir: string): Promise<string> {
  const out = await gitOrNull(dir, ['rev-parse', '--show-toplevel']);
  if (out === null) throw new NotAGitRepoError(dir);
  return out.trim();
}
