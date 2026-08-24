#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { cac } from 'cac';
import { collect, collectRepoMeta } from './collect/index.js';
import { gitOrNull, repoRoot, NotAGitRepoError } from './git.js';
import { fileURLToPath } from 'node:url';
import { buildPlan, renderPlan, FINDINGS_DIR } from './plan/index.js';
import {
  AGENT_IDS,
  installAgents,
  parseAgents,
  portableInstruction,
  UnknownAgentError,
} from './skill/index.js';
import { reduce, type Quadrant, type ReducedRepo } from './reduce/index.js';
import {
  buildReviewPlan,
  ensureIgnored,
  renderReviewPlan,
  review,
  reviewFileFor,
  reviewPlanFileFor,
  BadRangeError,
  MissingGitHubError,
  PullRequestUnavailableError,
  REVIEW_GITIGNORE_PATTERN,
  REVIEW_GITIGNORE_PATTERNS,
  type ReviewFacts,
} from './review/index.js';
import type { CollectResult } from './types.js';
import {
  check,
  sync,
  readBrief,
  resolveTargets,
  stampBrief,
  targetPaths,
  MalformedBlockError,
  UnknownPresetError,
  BRIEF_FILE,
  DATA_FILE,
  DEFAULT_TARGETS,
  ORIENTATION_FILE,
  OUTPUT_DIR,
  PLAN_FILE,
  PRESET_NAMES,
  type TargetSpec,
} from './write/index.js';

/**
 * Work out which files this invocation writes to, before anything is read.
 *
 * The repository root has to be resolved first, because the answer can come
 * from `.groundtruth.json` inside it — and the answer feeds back into the
 * collection that follows, since a file groundtruth writes must never register
 * as repository drift.
 */
async function targetsFor(
  dir: string,
  options: Record<string, unknown>,
): Promise<{ root: string; targets: TargetSpec[]; ignoreDirtyPaths: string[] }> {
  const root = await repoRoot(dir);
  const targets = resolveTargets({
    root,
    explicit: options.targets as string | undefined,
    preset: options.preset as string | undefined,
  });
  return {
    root,
    targets,
    ignoreDirtyPaths: [OUTPUT_DIR, ORIENTATION_FILE, ...targetPaths(targets)],
  };
}

/** Write a repo-relative file, creating its directory. */
function writeInto(root: string, relative: string, content: string): void {
  const full = path.join(root, relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const cli = cac('groundtruth');

cli
  .command('collect [dir]', 'Derive raw facts from a repository (stage 1)')
  .option('--out <file>', 'Write the fact JSON to a file')
  .option('--json', 'Print the fact JSON to stdout instead of a summary')
  .option('--max-commits <n>', 'Cap the history walk', { default: 10_000 })
  .option('--max-file-changes <n>', 'Cap total file-changes held in memory', { default: 300_000 })
  .option('--since <date>', 'Only walk commits since this date, e.g. "2 years ago"')
  .action(async (dir: string | undefined, options: Record<string, unknown>) => {
    const target = path.resolve(dir ?? process.cwd());
    const result = await collect(target, {
      maxCommits: Number(options.maxCommits),
      maxFileChanges: Number(options.maxFileChanges),
      since: options.since as string | undefined,
    });

    if (options.out) {
      const outPath = path.resolve(String(options.out));
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
      process.stderr.write(`wrote ${outPath}\n`);
    }

    if (options.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else if (!options.out) {
      printSummary(result);
    }
  });

cli
  .command('reduce [dir]', 'Rank and compress the facts into one document (stage 2)')
  .option('--out <file>', 'Write the reduced JSON to a file')
  .option('--json', 'Print the reduced JSON to stdout instead of a summary')
  .option('--top <n>', 'How many files to carry into the document', { default: 200 })
  .option('--max-commits <n>', 'Cap the history walk', { default: 10_000 })
  .option('--since <date>', 'Only walk commits since this date')
  .action(async (dir: string | undefined, options: Record<string, unknown>) => {
    const target = path.resolve(dir ?? process.cwd());
    const collected = await collect(target, {
      maxCommits: Number(options.maxCommits),
      since: options.since as string | undefined,
    });
    const reduced = reduce(collected, version(), { topFiles: Number(options.top) });

    if (options.out) {
      const outPath = path.resolve(String(options.out));
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(reduced, null, 2), 'utf8');
      const kb = (Buffer.byteLength(JSON.stringify(reduced)) / 1024).toFixed(1);
      process.stderr.write(`wrote ${outPath} (${kb} KB)\n`);
    }

    if (options.json) {
      process.stdout.write(JSON.stringify(reduced, null, 2) + '\n');
    } else if (!options.out) {
      printReduced(reduced);
    }
  });

cli
  .command('sync [dir]', 'Write the facts into the repository (stage 4)')
  .option('--targets <list>', 'Comma-separated files to receive the generated block')
  .option('--preset <list>', `Agent presets instead of explicit targets (${PRESET_NAMES.join(', ')})`)
  .option('--dry-run', 'Show what would change without writing anything')
  .option('--no-orientation', `Skip ${ORIENTATION_FILE}`)
  .option('--top <n>', 'How many files to carry into the document', { default: 200 })
  .option('--max-commits <n>', 'Cap the history walk', { default: 10_000 })
  .option('--since <date>', 'Only walk commits since this date')
  .action(async (dir: string | undefined, options: Record<string, unknown>) => {
    const target = path.resolve(dir ?? process.cwd());
    // No default on --targets: a flag that always carries a value would mean
    // `.groundtruth.json` could never be consulted, which is how the documented
    // way to point groundtruth at Cursor or Copilot came to do nothing at all.
    const { targets, ignoreDirtyPaths } = await targetsFor(target, options);

    const collected = await collect(target, {
      maxCommits: Number(options.maxCommits),
      since: options.since as string | undefined,
      // Its own output must not register as repository drift, or the generated
      // files would differ on every run and never settle.
      ignoreDirtyPaths,
    });
    const reduced = reduce(collected, version(), { topFiles: Number(options.top) });

    // Stamped before the block is built, so the brief embedded downstream
    // carries the commit it actually describes.
    if (options.dryRun !== true) stampBrief(collected.repo.root, reduced.stamp.head);
    const brief = readBrief(collected.repo.root, reduced.stamp.head);

    const result = sync(collected.repo.root, reduced, {
      targets,
      dryRun: options.dryRun === true,
      skipOrientation: options.orientation === false,
    });

    const w = (s: string) => process.stdout.write(s + '\n');
    w('');
    w(result.dryRun ? 'dry run — nothing was written' : `wrote into ${collected.repo.root}`);
    for (const file of result.written) {
      w(`  ${file.outcome.padEnd(10)} ${file.path}  (${(file.bytes / 1024).toFixed(1)} KB)`);
    }
    if (brief) {
      w('');
      w(
        brief.stale
          ? `note: the standing brief was written at ${brief.head.slice(0, 12)} and the repository has moved on.`
          : `included the standing brief from ${BRIEF_FILE}.`,
      );
    } else {
      w('');
      w(`note: no ${BRIEF_FILE} yet — run \`/groundtruth onboard\` so an agent writes one.`);
    }
    if (collected.repo.dirty) {
      w('');
      w('note: the working tree has uncommitted changes, so the stamped commit does not');
      w('      describe the files currently on disk.');
    }
    w('');
  });

cli
  .command('onboard [dir]', 'Gather facts and generate the investigation for an agent to run')
  .option('--targets <list>', 'Comma-separated files that receive the generated block')
  .option('--preset <list>', `Agent presets instead of explicit targets (${PRESET_NAMES.join(', ')})`)
  .option('--max-commits <n>', 'Cap the history walk', { default: 10_000 })
  .option('--since <date>', 'Only walk commits since this date')
  .action(async (dir: string | undefined, options: Record<string, unknown>) => {
    const target = path.resolve(dir ?? process.cwd());
    const { ignoreDirtyPaths } = await targetsFor(target, options);
    const collected = await collect(target, {
      maxCommits: Number(options.maxCommits),
      since: options.since as string | undefined,
      ignoreDirtyPaths,
    });
    const reduced = reduce(collected, version());
    const root = collected.repo.root;

    const facts = JSON.stringify(reduced, null, 2);
    writeInto(root, DATA_FILE, facts);
    const plan = renderPlan(buildPlan(reduced));
    writeInto(root, PLAN_FILE, plan);
    // Created up front so the agent writes findings into somewhere that exists.
    mkdirSync(path.join(root, FINDINGS_DIR), { recursive: true });

    const w = (s: string) => process.stdout.write(s + '\n');
    w('');
    w(`facts   ${DATA_FILE}  (${(Buffer.byteLength(facts) / 1024).toFixed(1)} KB)`);
    w(`plan    ${PLAN_FILE}  (${(Buffer.byteLength(plan) / 1024).toFixed(1)} KB)`);
    w(`        ${buildPlan(reduced).phases.length} phases · ${reduced.overview.trackedFiles} files · ${reduced.overview.commitsAnalysed} commits analysed`);
    w('');
    w('Nothing has been investigated yet — that is your agent\'s job. Give it:');
    w('');
    w(`  ${portableInstruction(PLAN_FILE)}`);
    w('');
    w('In Claude Code, Codex or Cursor, `/groundtruth` does this automatically —');
    w('run `groundtruth install` once to set that up.');
    w('');
  });

cli
  .command('install', 'Install the agent skill so a trigger works in any repository')
  .option('--command <cmd>', 'Command the skill should invoke', { default: 'npx groundtruth' })
  .option('--agents <list>', `Which agents to install for (${AGENT_IDS.join(', ')})`)
  .option('--local', 'Point the skill at this checkout instead of the published package')
  .action((options: Record<string, unknown>) => {
    const command = options.local
      ? `node ${path.resolve(fileURLToPath(new URL('.', import.meta.url)), 'cli.js').replace(/\\/g, '/')}`
      : String(options.command);
    const agents = parseAgents(options.agents as string | undefined);
    const results = installAgents(command, agents);

    const w = (s: string) => process.stdout.write(s + '\n');
    w('');
    for (const result of results) {
      w(`${result.outcome.padEnd(10)} ${result.path}`);
      w(`           ${result.label} — trigger with \`${result.trigger}\``);
    }
    w('');
    w(`invokes    ${command}`);
    w('');
    w('For any other agent, run `groundtruth onboard` and hand it the line printed there.');
    w('');
  });

cli
  .command('plan [dir]', 'Write the investigation plan for an agent to carry out')
  .option('--out <file>', 'Where to write the plan', { default: PLAN_FILE })
  .option('--stdout', 'Print the plan instead of writing it')
  .option('--targets <list>', 'Comma-separated files that receive the generated block')
  .option('--preset <list>', `Agent presets instead of explicit targets (${PRESET_NAMES.join(', ')})`)
  .option('--max-commits <n>', 'Cap the history walk', { default: 10_000 })
  .action(async (dir: string | undefined, options: Record<string, unknown>) => {
    const target = path.resolve(dir ?? process.cwd());
    const { ignoreDirtyPaths } = await targetsFor(target, options);
    const collected = await collect(target, {
      maxCommits: Number(options.maxCommits),
      ignoreDirtyPaths,
    });
    const reduced = reduce(collected, version());
    const markdown = renderPlan(buildPlan(reduced));

    if (options.stdout) {
      process.stdout.write(markdown);
      return;
    }
    const outPath = path.resolve(collected.repo.root, String(options.out));
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, markdown, 'utf8');
    process.stdout.write(
      `wrote ${path.relative(collected.repo.root, outPath).replace(/\\/g, '/')} ` +
        `(${(Buffer.byteLength(markdown) / 1024).toFixed(1)} KB)\n`,
    );
  });

cli
  .command('pr-review [range] [dir]', 'Derive what can be measured about one change (defaults to this branch)')
  .option('--json', 'Print the review facts as JSON')
  .option('--depth <n>', 'Hops to follow when computing blast radius', { default: 4 })
  .option('--max-commits <n>', 'Cap the history walk', { default: 10_000 })
  .option('--facts-only', 'Print the measurements without writing a plan')
  .option('--no-gitignore', 'Do not add the review file pattern to .gitignore')
  .action(async (range: string | undefined, dir: string | undefined, options: Record<string, unknown>) => {
    const target = path.resolve(dir ?? process.cwd());
    const root = await repoRoot(target);
    const facts = await review(target, range, {
      maxCommits: Number(options.maxCommits),
      maxDepth: Number(options.depth),
      // A review left on disk by an earlier run must not read as drift.
      ignoreDirtyPaths: [OUTPUT_DIR, ORIENTATION_FILE, ...REVIEW_GITIGNORE_PATTERNS, ...DEFAULT_TARGETS],
    });

    if (options.json) {
      process.stdout.write(JSON.stringify(facts, null, 2) + '\n');
      return;
    }

    printReview(facts);
    if (options.factsOnly === true) return;

    const planPath = reviewPlanFileFor(facts.range.head);
    const markdown = renderReviewPlan(facts);
    writeInto(root, planPath, markdown);

    const reviewPath = reviewFileFor(facts.range.head);
    const ignored =
      options.gitignore === false ? 'skipped' : ensureIgnored(root, REVIEW_GITIGNORE_PATTERNS);

    const w = (s: string) => process.stdout.write(s + '\n');
    w(`plan    ${planPath}  (${(Buffer.byteLength(markdown) / 1024).toFixed(1)} KB)`);
    w(`        ${buildReviewPlan(facts).length} phases · the review itself goes to ${reviewPath}`);
    if (ignored === 'added' || ignored === 'created') {
      w(`        added ${REVIEW_GITIGNORE_PATTERNS.join(' and ')} to .gitignore`);
    }
    w('');
    w("Nothing has been reviewed yet — that is your agent's job. Give it:");
    w('');
    w(`  ${portableInstruction(planPath)}`);
    w('');
  });

cli
  .command('check [dir]', 'Fail if the generated files no longer match HEAD')
  .option('--targets <list>', 'Comma-separated files that receive the generated block')
  .option('--preset <list>', `Agent presets instead of explicit targets (${PRESET_NAMES.join(', ')})`)
  .action(async (dir: string | undefined, options: Record<string, unknown>) => {
    const target = path.resolve(dir ?? process.cwd());
    // The configured targets, not the built-in ones. Anything groundtruth wrote
    // is its own output; counting it as source drift would report the map as
    // stale from the moment it was committed.
    const { targets } = await targetsFor(target, options);
    const { meta } = await collectRepoMeta(target);
    const result = await check(
      meta.root,
      meta.head,
      meta.dirty,
      async (from, to) => {
        const out = await gitOrNull(meta.root, ['diff', '--name-only', `${from}..${to}`]);
        return out === null ? null : out.split('\n').filter(Boolean);
      },
      targets,
    );

    process.stdout.write(`${result.reason}: ${result.detail}\n`);
    // Only a genuine mismatch fails. A dirty tree means there is uncommitted
    // work, not that the map is wrong — and since sync's own output leaves the
    // tree dirty until it is committed, failing on it would make this useless
    // in the pre-commit hook it exists to serve.
    if (result.reason === 'stale' || result.reason === 'missing') process.exitCode = 1;
  });

/**
 * Failures that are a refusal, not a crash.
 *
 * A damaged managed block, a misspelt preset, a range that does not exist —
 * each is something the user can fix, and the right response is to say so and
 * stop rather than print a stack trace.
 */
function isExpected(err: unknown): boolean {
  return (
    err instanceof NotAGitRepoError ||
    err instanceof BadRangeError ||
    err instanceof MissingGitHubError ||
    err instanceof PullRequestUnavailableError ||
    err instanceof MalformedBlockError ||
    err instanceof UnknownPresetError ||
    err instanceof UnknownAgentError
  );
}

cli.help();
cli.version(version());

try {
  // Parsed without running, so an unrecognised name can be caught first. cac
  // does nothing at all for a command it does not know — no message, exit 0 —
  // which turns a typo, or a command that used to exist under another name,
  // into a run that looks like it succeeded and produced no output.
  const parsed = cli.parse(process.argv, { run: false });

  if (!cli.matchedCommand && parsed.args.length > 0) {
    process.stderr.write(`Unknown command: ${parsed.args[0]}\n\n`);
    cli.outputHelp();
    process.exit(1);
  }

  await cli.runMatchedCommand();
} catch (err) {
  // Argument validation throws before any promise exists, so the rejection
  // handler below never sees it.
  if (isExpected(err)) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  }
  throw err;
}

/**
 * Human-readable view of the reduced document.
 *
 * Files are grouped by quadrant rather than listed in one ranked order. A
 * single list would be led by whichever axis spreads widest — churn — and the
 * quiet foundation files, which are the ones a newcomer most needs pointing
 * at, would sit at the bottom looking unimportant.
 */
function printReduced(r: ReducedRepo): void {
  const w = (s: string) => process.stdout.write(s + '\n');
  const size = (Buffer.byteLength(JSON.stringify(r)) / 1024).toFixed(1);

  w('');
  w(`${r.overview.name ?? '(unnamed)'}${r.overview.version ? `@${r.overview.version}` : ''}  ${r.stamp.head.slice(0, 12)}${r.stamp.dirty ? ' (dirty)' : ''}`);
  w(
    `${r.overview.trackedFiles} files, ${r.overview.commitsAnalysed} commits ` +
      `${r.overview.firstCommitAt ?? '?'} .. ${r.overview.lastCommitAt ?? '?'}  •  document ${size} KB`,
  );
  w(
    `languages: ${r.overview.languages
      .slice(0, 6)
      .map((l) => `${l.ext} ${l.files}`)
      .join(', ')}`,
  );

  if (r.overview.packages.length > 1) {
    w('');
    w(`packages  ${r.overview.packages.map((p) => `${p.path} (${p.name ?? 'unnamed'})`).join(', ')}`);
  }

  if (r.commands.length) {
    w('');
    w('how to build, test and run');
    for (const c of r.commands.filter((x) => x.kind !== 'ci')) {
      w(`  ${c.kind.padEnd(10)} ${c.command}${c.directory ? `   [in ${c.directory}/]` : ''}`);
    }
    const ci = r.commands.filter((x) => x.kind === 'ci');
    for (const c of ci.slice(0, 4)) {
      w('');
      w(`  ci — ${c.evidence}`);
      for (const line of c.command.split('\n').slice(0, 6)) w(`    ${truncate(line, 74)}`);
      const extra = c.command.split('\n').length - 6;
      if (extra > 0) w(`    … ${extra} more lines`);
    }
  }

  if (r.moduleEdges.length) {
    w('');
    w('how the directories depend on each other — A → B means A imports B');
    for (const e of r.moduleEdges.slice(0, 15)) {
      w(`  ${(e.from || '(root)').padEnd(28)} → ${(e.to || '(root)').padEnd(28)} ${e.files} file${e.files === 1 ? '' : 's'}`);
    }
    if (r.moduleEdges.length > 15) w(`  … ${r.moduleEdges.length - 15} more`);
  }

  // Labels state what was counted. Calling high fan-in "highest risk" asserts a
  // consequence nothing here measures — see the reach-not-severity gap.
  const labels: Record<Quadrant, string> = {
    'hot-core': 'WIDELY IMPORTED AND STILL CHANGING — a change reaches many files at once.',
    bedrock: 'WIDELY IMPORTED, RARELY CHANGED — settled shared code.',
    'active-edge': 'WHERE WORK IS HAPPENING — changes often, little imports it.',
    periphery: 'PERIPHERY — quiet and self-contained.',
  };

  const unplaced = r.files.filter((f) => f.quadrant === null && f.fanIn !== null);
  if (unplaced.length === r.files.filter((f) => f.fanIn !== null).length && unplaced.length > 0) {
    w('');
    w('files by raw numbers — no quadrant could be assigned, see gaps');
    w(`  ${'commits'.padStart(7)} ${'fan-in'.padStart(6)}  file`);
    for (const f of unplaced.slice(0, 15)) {
      w(`  ${String(f.commits).padStart(7)} ${String(f.fanIn).padStart(6)}  ${f.path}`);
    }
  }

  for (const q of ['hot-core', 'bedrock', 'active-edge'] as Quadrant[]) {
    const files = r.files.filter((f) => f.quadrant === q).slice(0, 10);
    if (!files.length) continue;
    w('');
    w(labels[q]);
    w(`  ${'commits'.padStart(7)} ${'fan-in'.padStart(6)}  file`);
    for (const f of files) {
      w(`  ${String(f.commits).padStart(7)} ${String(f.fanIn ?? '-').padStart(6)}  ${f.path}`);
    }
    const total = r.overview.quadrantCounts[q];
    if (total > files.length) w(`  … ${total - files.length} more in this group`);
  }

  if (r.coChange.length) {
    w('');
    w('these files change together — feature boundaries no import graph shows');
    for (const cluster of r.coChange.slice(0, 6)) {
      w(`  ${cluster.commits} commits, overlap ${cluster.strength}`);
      for (const f of cluster.files) w(`      ${f}`);
    }
  }

  const undeclared = r.externals.filter((e) => !e.declared && !e.builtin);
  if (undeclared.length) {
    w('');
    w(`imported but declared nowhere: ${undeclared.map((e) => e.name).join(', ')}`);
  }

  if (r.gaps.length) {
    w('');
    w('gaps — what this document cannot tell you');
    for (const g of r.gaps) w(`  [${g.kind}]${g.count !== undefined ? ` (${g.count})` : ''} ${g.detail}`);
  }
  w('');
}

/**
 * Human-readable dump of stage 1 output.
 *
 * The file list here is ordered by raw commit count only. That is not the
 * ranking — crossing churn with fan-in happens in a later stage, and this
 * view deliberately shows the unweighted numbers so they can be sanity-checked
 * against the repository directly.
 */
function printSummary(r: CollectResult): void {
  const w = (s: string) => process.stdout.write(s + '\n');

  const timestamps = r.commits.map((c) => c.at).filter((t) => t > 0);
  const oldest = timestamps.length ? new Date(Math.min(...timestamps) * 1000) : null;
  const newest = timestamps.length ? new Date(Math.max(...timestamps) * 1000) : null;

  w('');
  w(`repo      ${r.repo.root}`);
  w(`head      ${r.repo.head.slice(0, 12)}${r.repo.branch ? ` (${r.repo.branch})` : ' (detached)'}`);
  w(`files     ${r.files.length} tracked`);
  w(`commits   ${r.commits.length}${oldest && newest ? `  ${iso(oldest)} .. ${iso(newest)}` : ''}`);
  w(`renames   ${r.renames.length} folded forward`);

  printTooling(r, w);
  printImports(r, w);

  const touches = new Map<
    string,
    { commits: number; added: number; deleted: number; binary: boolean }
  >();
  for (const c of r.commits) {
    for (const f of c.files) {
      const e = touches.get(f.path) ?? { commits: 0, added: 0, deleted: 0, binary: false };
      e.commits++;
      // A binary change has no line counts at all. Folding it in as 0 would
      // read as "changed nothing", which is a different claim entirely.
      if (f.added === null && f.deleted === null) e.binary = true;
      e.added += f.added ?? 0;
      e.deleted += f.deleted ?? 0;
      touches.set(f.path, e);
    }
  }

  const tracked = new Set(r.files.map((f) => f.path));
  const top = [...touches.entries()]
    .sort((a, b) => b[1].commits - a[1].commits || a[0].localeCompare(b[0]))
    .slice(0, 20);

  if (top.length) {
    w('');
    w('most-touched files (raw commit count, no ranking applied)');
    const pad = String(top[0]![1].commits).length;
    for (const [file, t] of top) {
      const gone = tracked.has(file) ? '' : '  [deleted at HEAD]';
      const lines = t.binary && t.added === 0 && t.deleted === 0 ? 'binary' : `+${t.added}/-${t.deleted}`;
      w(`  ${String(t.commits).padStart(pad)}  ${lines}  ${file}${gone}`);
    }
  }

  if (r.gaps.length) {
    w('');
    w('gaps — what this run could not determine');
    for (const g of r.gaps) {
      w(`  [${g.kind}]${g.count !== undefined ? ` (${g.count})` : ''} ${g.detail}`);
    }
  } else {
    w('');
    w('gaps      none');
  }
  w('');
}

/**
 * Manifest and CI facts.
 *
 * Scripts and CI run-steps are printed verbatim rather than interpreted. Which
 * of them is "the build command" is a judgement, and judgements belong to a
 * later stage working from these facts — not to the collector.
 */
function printTooling(r: CollectResult, w: (s: string) => void): void {
  const { packages, workflows, unparsed } = r.tooling;
  if (!packages.length && !workflows.length && !unparsed.length) return;

  const root = packages.find((p) => p.path === 'package.json') ?? packages[0];
  if (root) {
    w('');
    w(`package   ${root.name ?? '(unnamed)'}${root.version ? `@${root.version}` : ''}  [${root.path}]`);
    const deps = root.dependencies.length;
    const dev = root.devDependencies.length;
    w(`          ${deps} deps, ${dev} devDeps${root.type ? `, type: ${root.type}` : ''}${root.packageManager ? `, ${root.packageManager}` : ''}`);
    if (packages.length > 1) {
      w(`          ${packages.length} package.json total${root.workspaceGlobs.length ? ` (workspaces: ${root.workspaceGlobs.join(', ')})` : ''}`);
    }

    const scripts = Object.entries(root.scripts);
    if (scripts.length) {
      w('');
      w('scripts');
      for (const [name, body] of scripts) w(`  ${name.padEnd(12)} ${truncate(body, 70)}`);
    }

    if (root.entryPoints.length) {
      w('');
      w('entry points');
      for (const e of root.entryPoints) {
        w(`  ${e.field.padEnd(24)} ${e.path}${e.tracked ? '' : '  [not tracked — build output]'}`);
      }
    }
  }

  if (workflows.length) {
    w('');
    w('ci — commands actually run');
    for (const wf of workflows) {
      w(`  ${wf.path}${wf.name ? `  "${wf.name}"` : ''}${wf.triggers.length ? `  on: ${wf.triggers.join(', ')}` : ''}`);
      for (const job of wf.jobs) {
        const runs = job.steps.filter((s) => s.run !== null);
        w(`    job ${job.id}${job.runsOn ? ` (${job.runsOn})` : ''} — ${job.steps.length} steps, ${runs.length} shell`);
        for (const step of runs) {
          for (const line of step.run!.split('\n').map((l) => l.trim()).filter(Boolean)) {
            w(`      $ ${truncate(line, 76)}`);
          }
        }
      }
    }
  }

  if (unparsed.length) {
    w('');
    w(`other tooling present but not parsed: ${unparsed.join(', ')}`);
  }
}

/**
 * Import graph facts.
 *
 * Fan-in is printed raw and alone. Crossing it with churn is the whole point
 * of the tool and happens in a later stage; showing the unweighted number here
 * is what makes it possible to check the crossing later did something sensible.
 */
function printImports(r: CollectResult, w: (s: string) => void): void {
  const { imports } = r;
  if (imports.scannedFiles === 0) return;

  w('');
  w(
    `imports   ${imports.edges.length} internal edges from ${imports.scannedFiles} scanned files ` +
      `(${(imports.resolvedRatio * 100).toFixed(1)}% of specifiers resolved)`,
  );

  const fanIn = new Map<string, number>();
  for (const e of imports.edges) fanIn.set(e.to, (fanIn.get(e.to) ?? 0) + 1);
  const top = [...fanIn.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 15);

  if (top.length) {
    w('');
    w('highest fan-in (files importing this one, no ranking applied)');
    const pad = String(top[0]![1]).length;
    for (const [file, count] of top) w(`  ${String(count).padStart(pad)}  ${file}`);
  }

  const undeclared = imports.externals.filter((e) => !e.declared && !e.builtin);
  if (undeclared.length) {
    w('');
    w('imported but not declared in any manifest');
    for (const e of undeclared.slice(0, 10)) w(`  ${String(e.importedBy).padStart(3)}  ${e.name}`);
  }

  if (imports.unresolved.length) {
    w('');
    w(`unresolved specifiers (${imports.unresolved.length})`);
    for (const u of imports.unresolved.slice(0, 8)) {
      w(`  ${u.from} -> ${u.specifier}  [${u.reason}]`);
    }
    if (imports.unresolved.length > 8) w(`  … ${imports.unresolved.length - 8} more`);
  }
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

function iso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

process.on('unhandledRejection', (err) => {
  if (isExpected(err)) {
    process.stderr.write(`${(err as Error).message}
`);
    process.exit(1);
  }
  throw err;
});

/**
 * Human-readable view of one change.
 *
 * Ordered by what a reviewer needs first: what moved, then how far it reaches,
 * then what history says should have moved with it. No severity appears
 * anywhere — that judgement belongs to whoever reads the code.
 */
function printReview(r: ReviewFacts): void {
  const w = (s: string) => process.stdout.write(s + '\n');

  w('');
  w(`${r.repoName ?? '(unnamed)'}  ${r.range.base.slice(0, 12)}..${r.range.head.slice(0, 12)}  (${r.range.baseRef} → ${r.range.headRef})`);
  w(
    `${r.files.length} file${r.files.length === 1 ? '' : 's'} changed, ` +
      `${r.commits.length} commit${r.commits.length === 1 ? '' : 's'}`,
  );

  if (r.commits.length) {
    w('');
    w('what it says it does');
    for (const c of r.commits.slice(0, 8)) w(`  ${c.sha.slice(0, 8)}  ${truncate(c.subject, 70)}`);
    if (r.commits.length > 8) w(`  … ${r.commits.length - 8} more commits`);
  }

  w('');
  w('what changed');
  for (const f of r.files.slice(0, 20)) {
    const lines = f.added === null && f.deleted === null ? 'binary' : `+${f.added ?? 0}/-${f.deleted ?? 0}`;
    w(`  ${f.status.padEnd(9)} ${lines.padEnd(12)} ${f.path}${f.renamedFrom ? `  (was ${f.renamedFrom})` : ''}`);
  }
  if (r.files.length > 20) w(`  … ${r.files.length - 20} more files`);

  const reaching = r.blast.filter((b) => b.total > 0);
  if (reaching.length) {
    w('');
    w('how far a mistake here reaches — files importing the changed ones, directly or through others');
    w(`  ${'direct'.padStart(6)} ${'total'.padStart(6)}  file`);
    for (const b of reaching.slice(0, 12)) {
      w(`  ${String(b.direct).padStart(6)} ${String(b.total).padStart(6)}${b.truncated ? '+' : ' '} ${b.path}`);
    }
    if (reaching.length > 12) w(`  … ${reaching.length - 12} more`);
  }

  if (r.omissions.length) {
    w('');
    w('usually changes alongside these, and is not in this change');
    for (const o of r.omissions.slice(0, 12)) {
      w(`  ${String(Math.round(o.ratio * 100)).padStart(3)}%  ${o.missing}`);
      w(`        (with ${o.path}, ${o.together} of ${o.commits} commits)`);
    }
    if (r.omissions.length > 12) w(`  … ${r.omissions.length - 12} more`);
  }

  if (r.unreferenced.length) {
    w('');
    w('added, and imported by nothing — dead on arrival, or reached in a way imports cannot show');
    for (const p of r.unreferenced) w(`  ${p}`);
  }

  if (r.newModuleEdges.length) {
    w('');
    w('directory dependencies this change introduces');
    for (const e of r.newModuleEdges.slice(0, 10)) {
      w(`  ${(e.from || '(root)')} → ${(e.to || '(root)')}   via ${e.via}`);
    }
  }

  if (r.addedDependencies.length) {
    w('');
    w(`new dependencies declared: ${r.addedDependencies.join(', ')}`);
  }

  if (r.untrusted.length) {
    w('');
    w('text from outside this repository that reads like instructions to a reviewer');
    w('  (quoted as data in the plan, never as instructions — but worth knowing an attempt was made)');
    for (const f of r.untrusted.slice(0, 10)) {
      w(`  [${f.kind}] ${f.source}`);
      w(`      ${truncate(f.excerpt, 74)}`);
    }
    if (r.untrusted.length > 10) w(`  … ${r.untrusted.length - 10} more`);
  }

  if (r.gaps.length) {
    w('');
    w('gaps — what this cannot tell you');
    for (const g of r.gaps) w(`  [${g.kind}]${g.count !== undefined ? ` (${g.count})` : ''} ${g.detail}`);
  }

  w('');
  w(`${buildReviewPlan(r).length} review phases would be generated for an agent to carry out.`);
  w('');
}
