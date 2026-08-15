import { gitOrNull } from '../git.js';
import type { CollectOptions, CommitFact, CommitFileChange, Gap } from '../types.js';

/** Separates commit records. Injected via --format so parsing does not depend on git's own terminator choice. */
const REC = '\x01';
/** Separates fields within a commit header. */
const FIELD = '\x1f';

export const DEFAULT_MAX_COMMITS = 10_000;

/**
 * Default ceiling on total file-changes held in memory.
 *
 * Measured cost is roughly 1 KB of heap per change, so this caps history at a
 * few hundred MB — comfortable on any machine, and far above what a normal
 * repository produces (a 6k-commit repo measured 12k changes, 25x under).
 */
export const DEFAULT_MAX_FILE_CHANGES = 300_000;

/**
 * Commits read to estimate how expensive the full walk will be.
 *
 * Enough to average out one unusual commit, cheap enough that paying for it on
 * every run does not matter.
 */
const PROBE_COMMITS = 300;

export interface Rename {
  from: string;
  to: string;
  sha: string;
}

export interface ParseResult {
  commits: CommitFact[];
  renames: Rename[];
  /** Total file-changes parsed across all commits. */
  changeCount: number;
  /** True when parsing stopped early because the file-change budget ran out. */
  truncated: boolean;
}

export interface HistoryResult {
  commits: CommitFact[];
  renames: Rename[];
  gaps: Gap[];
}

/**
 * One `git log` pass yields churn, co-change, recency, authorship and file age.
 *
 * Deliberately not `--follow`: it only accepts a single pathspec and would mean
 * one git process per file. Rename tracking is done here instead, from `-M`.
 * `--no-merges` because merge commits would double-count every change they carry.
 */
export async function collectHistory(root: string, opts: CollectOptions = {}): Promise<HistoryResult> {
  const maxCommits = opts.maxCommits ?? DEFAULT_MAX_COMMITS;
  const maxFileChanges = opts.maxFileChanges ?? DEFAULT_MAX_FILE_CHANGES;
  const gaps: Gap[] = [];

  // Phase 1 — probe. Sizing the walk before the real one runs is what keeps a
  // monorepo from materialising hundreds of MB of git output in one string.
  // Parsing alone is 1.5% of runtime, so a second pass over these commits is
  // far cheaper than guessing wrong.
  const probeCount = Math.min(PROBE_COMMITS, maxCommits);
  const probeRaw = await runLog(root, opts, probeCount);
  if (probeRaw === null) {
    return {
      commits: [],
      renames: [],
      gaps: [
        {
          kind: 'history-unavailable',
          detail: 'git log produced no output — repository has no commits reachable from HEAD.',
        },
      ],
    };
  }

  const probe = parseGitLog(probeRaw, { maxFileChanges });

  // The probe alone blew the budget: a handful of recent commits already
  // exceed it. Nothing wider is affordable, so stop here and say so.
  if (probe.truncated) {
    gaps.push({
      kind: 'history-budget-exceeded',
      detail:
        `Stopped after ${probe.changeCount} file-changes across ${probe.commits.length} commits — ` +
        `the file-change budget of ${maxFileChanges} was reached within the first ${probeCount} commits. ` +
        `Raise --max-file-changes to widen the window.`,
      count: probe.changeCount,
    });
    return { commits: probe.commits, renames: probe.renames, gaps: [...gaps, ...windowGaps(opts)] };
  }

  // Whole history already in hand — the repo is smaller than the probe window.
  if (probe.commits.length < probeCount) {
    return { commits: probe.commits, renames: probe.renames, gaps: [...gaps, ...windowGaps(opts)] };
  }

  // Phase 2 — size the real walk from what the probe cost.
  const changesPerCommit = probe.changeCount / probe.commits.length || 1;
  const affordable = Math.max(1, Math.floor(maxFileChanges / changesPerCommit));
  const allowed = Math.min(maxCommits, affordable);

  if (affordable < maxCommits) {
    gaps.push({
      kind: 'history-budget-truncated',
      detail:
        `History walk limited to ${allowed} commits to stay within the file-change budget of ` +
        `${maxFileChanges} (recent commits average ${changesPerCommit.toFixed(1)} changed files each). ` +
        `Older commits are not reflected in churn or co-change. Raise --max-file-changes to widen the window.`,
      count: allowed,
    });
  }

  const raw = allowed <= probeCount ? probeRaw : await runLog(root, opts, allowed);
  if (raw === null) {
    return { commits: probe.commits, renames: probe.renames, gaps: [...gaps, ...windowGaps(opts)] };
  }

  const result = parseGitLog(raw, { maxFileChanges });

  // Phase 3 — backstop. The estimate is an average, so a mass rename deeper in
  // history can still blow past it. Parsing stops dead rather than trusting it.
  if (result.truncated) {
    gaps.push({
      kind: 'history-budget-exceeded',
      detail:
        `Stopped after ${result.changeCount} file-changes across ${result.commits.length} commits — ` +
        `the file-change budget of ${maxFileChanges} was reached earlier than estimated, which means ` +
        `older commits touch far more files than recent ones (often a mass rename or vendored tree).`,
      count: result.changeCount,
    });
  } else if (result.commits.length >= maxCommits) {
    gaps.push({
      kind: 'history-truncated',
      detail: `History walk stopped at the --max-commits limit of ${maxCommits}. Commits older than the oldest one collected are not reflected in churn or co-change.`,
      count: maxCommits,
    });
  }

  return { commits: result.commits, renames: result.renames, gaps: [...gaps, ...windowGaps(opts)] };
}

function runLog(root: string, opts: CollectOptions, maxCount: number): Promise<string | null> {
  const args = [
    'log',
    '--no-merges',
    '-M',
    '--numstat',
    '-z',
    `--format=${REC}%H${FIELD}%ct${FIELD}%ae${FIELD}%s`,
    `--max-count=${maxCount}`,
  ];
  if (opts.since) args.push(`--since=${opts.since}`);
  return gitOrNull(root, args);
}

function windowGaps(opts: CollectOptions): Gap[] {
  if (!opts.since) return [];
  return [
    {
      kind: 'history-windowed',
      detail: `History was limited to commits since "${opts.since}". Signals describe that window only.`,
    },
  ];
}

/**
 * Parse the output of the log invocation above.
 *
 * Exported so the format handling can be tested against fixtures without
 * needing a repository shaped a particular way.
 *
 * Rename folding: git reports commits newest-first, so by the time an older
 * commit mentions a path, any rename that path underwent later has already
 * been seen. Attributing that history to the path as it exists at HEAD keeps a
 * file that moved from appearing as two unrelated half-histories.
 */
export function parseGitLog(raw: string, opts: { maxFileChanges?: number } = {}): ParseResult {
  const budget = opts.maxFileChanges ?? Infinity;
  const commits: CommitFact[] = [];
  const renames: Rename[] = [];
  /** oldPath -> path as of HEAD */
  const alias = new Map<string, string>();
  let changeCount = 0;
  let truncated = false;

  const records = raw.split(REC);
  // records[0] is whatever preceded the first commit header — always empty.
  for (let r = 1; r < records.length; r++) {
    const record = records[r]!;
    const brk = record.search(/[\n\0]/);
    const header = brk === -1 ? record : record.slice(0, brk);
    const body = brk === -1 ? '' : record.slice(brk);

    const fields = header.split(FIELD);
    if (fields.length < 4) continue;
    const sha = fields[0]!;
    const at = Number.parseInt(fields[1]!, 10);
    if (!sha || Number.isNaN(at)) continue;
    const authorEmail = fields[2]!;
    const subject = fields.slice(3).join(FIELD);

    // Entries are NUL-terminated. A rename is a three-token sequence:
    // "added\tdeleted\t", then the old path, then the new path.
    const tokens = body
      .split('\0')
      .map((t) => t.replace(/^\n+/, ''))
      .filter((t) => t !== '');

    const files: CommitFileChange[] = [];
    let i = 0;
    while (i < tokens.length) {
      const parts = tokens[i++]!.split('\t');
      if (parts.length < 3) continue;

      // Binary files are reported as "-" rather than a line count.
      const added = parts[0] === '-' ? null : Number.parseInt(parts[0]!, 10);
      const deleted = parts[1] === '-' ? null : Number.parseInt(parts[1]!, 10);

      let path = parts.slice(2).join('\t');
      let renamedFrom: string | undefined;
      if (path === '') {
        if (i + 1 >= tokens.length) break;
        renamedFrom = tokens[i++]!;
        path = tokens[i++]!;
      }

      const current = alias.get(path) ?? path;
      if (renamedFrom !== undefined) {
        alias.set(renamedFrom, current);
        renames.push({ from: renamedFrom, to: current, sha });
      }

      const change: CommitFileChange = {
        path: current,
        added: Number.isNaN(added as number) ? null : added,
        deleted: Number.isNaN(deleted as number) ? null : deleted,
      };
      if (renamedFrom !== undefined) change.renamedFrom = renamedFrom;
      files.push(change);
    }

    commits.push({ sha, at, authorEmail, subject, files });
    changeCount += files.length;

    // The budget is checked between commits, never inside one. A half-read
    // commit would silently understate that commit's co-change footprint,
    // which is worse than stopping one commit later than asked.
    if (changeCount >= budget) {
      truncated = r < records.length - 1;
      break;
    }
  }

  return { commits, renames, changeCount, truncated };
}
