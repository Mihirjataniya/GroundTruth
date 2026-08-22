import { execa } from 'execa';
import { git, gitOrNull } from '../git.js';

/** Comments read from a pull request. Enough for context, not the whole thread. */
const MAX_COMMENTS = 20;

/**
 * Accounts that post machinery rather than opinion.
 *
 * Every one of these routinely comments on a pull request with a deploy URL,
 * a coverage delta, or an encoded payload. On a real pull request the first
 * comment in the thread was a Vercel blob of base64 — carried into the plan it
 * costs the agent context and teaches it the discussion section is not worth
 * reading, which is worse than showing no discussion at all.
 */
const BOT_LOGINS = new Set([
  'vercel',
  'netlify',
  'github-actions',
  'dependabot',
  'renovate',
  'codecov',
  'coderabbitai',
  'sonarcloud',
  'snyk-bot',
  'greenkeeper',
  'allcontributors',
  'stale',
  'semantic-release-bot',
  'changeset-bot',
  'socket-security',
]);

/** Whether a comment came from machinery rather than a person. */
export function isBotComment(author: string | null, body: string): boolean {
  const login = (author ?? '').toLowerCase().replace(/\[bot\]$/, '');
  if (login && (BOT_LOGINS.has(login) || (author ?? '').toLowerCase().endsWith('[bot]'))) {
    return true;
  }

  // An encoded payload posted by an integration that is not on the list. A run
  // of this length without a space is not something a person typed.
  return /[A-Za-z0-9+/=]{120,}/.test(body);
}

/** Drop machine comments, then cap what is left. */
function usefulComments(
  raw: Array<{ author: string | null; body: string }>,
): Array<{ author: string | null; body: string }> {
  return raw
    .filter((c) => c.body.trim() !== '' && !isBotComment(c.author, c.body))
    .slice(0, MAX_COMMENTS);
}

export interface PullRequestFacts {
  number: number;
  title: string;
  /** The description, verbatim. A claim by its author, never a measurement. */
  body: string;
  author: string | null;
  baseRef: string;
  headRef: string;
  url: string | null;
  state: string | null;
  draft: boolean;
  labels: string[];
  /** Issues GitHub reports this pull request would close. */
  closesIssues: Array<{ number: number; title: string }>;
  comments: Array<{ author: string | null; body: string }>;
  /** How the facts were obtained, so the reader knows what backed them. */
  source: 'gh' | 'api';
}

export class MissingGitHubError extends Error {
  constructor(public readonly reference: string) {
    super(
      [
        `Reading pull request ${reference} needs access to GitHub.`,
        '',
        '  install gh:  https://cli.github.com   then  gh auth login',
        '  or a token:  set GH_TOKEN or GITHUB_TOKEN in your environment',
        '',
        'Or review the branch directly, which needs neither:',
        '',
        '  groundtruth pr-review main..HEAD',
      ].join('\n'),
    );
    this.name = 'MissingGitHubError';
  }
}

export class PullRequestUnavailableError extends Error {
  constructor(reference: string, detail: string) {
    super(`Could not read pull request ${reference}: ${detail}`);
    this.name = 'PullRequestUnavailableError';
  }
}

/** A bare number means a pull request; anything else is a git range. */
export function isPullRequestRef(spec: string): boolean {
  return /^#?\d+$/.test(spec.trim());
}

export function pullRequestNumber(spec: string): number {
  return Number.parseInt(spec.trim().replace(/^#/, ''), 10);
}

/**
 * The pull request open for the branch currently checked out, if there is one.
 *
 * `gh pr view` with no number already answers this, so the number a user would
 * otherwise have to look up and type is available for free. Any failure — no
 * pull request, no gh, no network — is a null rather than an error, because
 * this is only ever used to guess a default that the caller can fall back from.
 */
export async function currentBranchPullRequest(root: string): Promise<number | null> {
  if (!(await hasGh())) return null;
  try {
    const { stdout } = await execa('gh', ['pr', 'view', '--json', 'number'], {
      cwd: root,
      timeout: 20_000,
    });
    const json = JSON.parse(stdout) as { number?: unknown };
    return typeof json.number === 'number' ? json.number : null;
  } catch {
    return null;
  }
}

/** Whether the `gh` CLI is installed and can be run. */
export async function hasGh(): Promise<boolean> {
  try {
    await execa('gh', ['--version'], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export function githubToken(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.GH_TOKEN || env.GITHUB_TOKEN || null;
}

/**
 * Owner and repository name, read from whichever remote points at GitHub.
 *
 * `origin` is tried first but not required — a fork workflow routinely names
 * the canonical repository something else.
 */
export async function githubSlug(root: string): Promise<{ owner: string; repo: string } | null> {
  const raw = await gitOrNull(root, ['remote', '-v']);
  if (raw === null) return null;

  const remotes = new Map<string, string>();
  for (const line of raw.split('\n')) {
    const [name, url] = line.split(/\s+/);
    if (name && url && !remotes.has(name)) remotes.set(name, url);
  }

  const ordered = [
    ...(remotes.has('origin') ? [remotes.get('origin')!] : []),
    ...[...remotes.entries()].filter(([n]) => n !== 'origin').map(([, u]) => u),
  ];

  for (const url of ordered) {
    const match = /github\.com[:/]([^/]+)\/([^/\s]+?)(?:\.git)?$/.exec(url);
    if (match) return { owner: match[1]!, repo: match[2]! };
  }
  return null;
}

/**
 * Read a pull request's metadata.
 *
 * `gh` first because it carries the user's existing authentication and works
 * for private repositories without anything being configured. A token is the
 * fallback, and when neither is present the caller is told how to fix it
 * rather than being handed a review with the description silently missing —
 * the description is half of why the change was raised.
 */
export async function fetchPullRequest(
  root: string,
  number: number,
): Promise<PullRequestFacts> {
  if (await hasGh()) {
    try {
      return await viaGh(root, number);
    } catch (err) {
      // gh exists but could not answer — unauthenticated, wrong repo, no
      // network. Fall through to the token path before giving up.
      if (!githubToken()) {
        throw new PullRequestUnavailableError(
          `#${number}`,
          err instanceof Error ? firstLine(err.message) : String(err),
        );
      }
    }
  }

  const token = githubToken();
  if (!token) throw new MissingGitHubError(`#${number}`);

  const slug = await githubSlug(root);
  if (!slug) {
    throw new PullRequestUnavailableError(`#${number}`, 'no GitHub remote is configured here');
  }
  return viaApi(slug, number, token);
}

async function viaGh(root: string, number: number): Promise<PullRequestFacts> {
  const fields = [
    'number',
    'title',
    'body',
    'author',
    'baseRefName',
    'headRefName',
    'url',
    'state',
    'isDraft',
    'labels',
    'closingIssuesReferences',
    'comments',
  ].join(',');

  const { stdout } = await execa('gh', ['pr', 'view', String(number), '--json', fields], {
    cwd: root,
    timeout: 30_000,
  });
  const json = JSON.parse(stdout) as Record<string, any>;

  return {
    number: json.number ?? number,
    title: json.title ?? '',
    body: json.body ?? '',
    author: json.author?.login ?? null,
    baseRef: json.baseRefName ?? '',
    headRef: json.headRefName ?? '',
    url: json.url ?? null,
    state: json.state ?? null,
    draft: json.isDraft === true,
    labels: Array.isArray(json.labels) ? json.labels.map((l: any) => l.name).filter(Boolean) : [],
    closesIssues: Array.isArray(json.closingIssuesReferences)
      ? json.closingIssuesReferences.map((i: any) => ({ number: i.number, title: i.title ?? '' }))
      : [],
    comments: Array.isArray(json.comments)
      ? usefulComments(
          json.comments.map((c: any) => ({ author: c.author?.login ?? null, body: c.body ?? '' })),
        )
      : [],
    source: 'gh',
  };
}

async function viaApi(
  slug: { owner: string; repo: string },
  number: number,
  token: string,
): Promise<PullRequestFacts> {
  const base = `https://api.github.com/repos/${slug.owner}/${slug.repo}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'groundtruth',
  };

  const response = await fetch(`${base}/pulls/${number}`, { headers });
  if (!response.ok) {
    throw new PullRequestUnavailableError(
      `#${number}`,
      `GitHub returned ${response.status} ${response.statusText}`,
    );
  }
  const pr = (await response.json()) as Record<string, any>;

  // Comments are a second request and are not worth failing the whole review
  // over, so a failure here degrades to none rather than throwing.
  let comments: PullRequestFacts['comments'] = [];
  try {
    const commentResponse = await fetch(
      `${base}/issues/${number}/comments?per_page=${MAX_COMMENTS * 2}`,
      { headers },
    );
    if (commentResponse.ok) {
      const list = (await commentResponse.json()) as Array<Record<string, any>>;
      comments = usefulComments(
        list.map((c) => ({ author: c.user?.login ?? null, body: c.body ?? '' })),
      );
    }
  } catch {
    comments = [];
  }

  return {
    number: pr.number ?? number,
    title: pr.title ?? '',
    body: pr.body ?? '',
    author: pr.user?.login ?? null,
    baseRef: pr.base?.ref ?? '',
    headRef: pr.head?.ref ?? '',
    url: pr.html_url ?? null,
    state: pr.state ?? null,
    draft: pr.draft === true,
    labels: Array.isArray(pr.labels) ? pr.labels.map((l: any) => l.name).filter(Boolean) : [],
    // The REST endpoint does not resolve closing references; the body is where
    // they are stated, and the agent reads that.
    closesIssues: [],
    comments,
    source: 'api',
  };
}

/**
 * Make a pull request's head commit available locally.
 *
 * A fork's branch is not in the local clone at all, so its commits have to be
 * fetched before anything can be diffed against them.
 */
export async function fetchPullRequestRefs(
  root: string,
  number: number,
  baseRef: string,
): Promise<{ baseRef: string; headRef: string }> {
  const local = `refs/groundtruth/pr/${number}`;
  try {
    await git(root, ['fetch', '--quiet', 'origin', `pull/${number}/head:${local}`, '--force']);
  } catch (err) {
    throw new PullRequestUnavailableError(
      `#${number}`,
      `could not fetch its commits (${err instanceof Error ? firstLine(err.message) : String(err)})`,
    );
  }

  // The base branch may not exist locally either, and the remote-tracking copy
  // is the one guaranteed to match what the pull request was opened against.
  const candidates = [`origin/${baseRef}`, baseRef];
  for (const candidate of candidates) {
    const exists = await gitOrNull(root, ['rev-parse', '--verify', `${candidate}^{commit}`]);
    if (exists) return { baseRef: candidate, headRef: local };
  }

  await git(root, ['fetch', '--quiet', 'origin', `${baseRef}:refs/groundtruth/base/${number}`, '--force']);
  return { baseRef: `refs/groundtruth/base/${number}`, headRef: local };
}

function firstLine(s: string): string {
  return s.split('\n')[0] ?? s;
}
