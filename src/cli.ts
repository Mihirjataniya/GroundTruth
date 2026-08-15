#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { cac } from 'cac';
import { collect } from './collect/index.js';
import { NotAGitRepoError } from './git.js';
import type { CollectResult } from './types.js';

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

cli.help();
cli.version(version());
cli.parse();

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
  if (err instanceof NotAGitRepoError) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
  throw err;
});
