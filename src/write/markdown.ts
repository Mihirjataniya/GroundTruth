import type { ReducedRepo, Quadrant } from '../reduce/types.js';

export interface BriefContext {
  /** The agent-written standing brief. */
  markdown: string;
  /** Commit the brief was written from. */
  head: string;
  /** True when the repository has moved past that commit. */
  stale: boolean;
}

/**
 * Kept small deliberately: this text is loaded into every agent session.
 *
 * The limits tighten once a brief is present. The brief already names which
 * files matter and why, so long ranked tables become the expensive half of a
 * duplicate — and the budget is better spent on the half that came from
 * reading the code.
 */
const AGENT_LIMITS = { bedrock: 12, hotCore: 12, activeEdge: 8, clusters: 6, commands: 8, moduleEdges: 14 };
const BRIEFED_LIMITS = { bedrock: 5, hotCore: 5, activeEdge: 3, clusters: 3, commands: 8, moduleEdges: 8 };
const HUMAN_LIMITS = { perQuadrant: 15, clusters: 10, modules: 25, moduleEdges: 40 };

/**
 * The block written into CLAUDE.md, AGENTS.md and friends.
 *
 * Written for an agent, so it is dense and instruction-shaped rather than
 * narrative: what to be careful with, what to check alongside what, and an
 * explicit list of what is *not* known. That last part matters most — an agent
 * told nothing about a gap will fill it with a confident guess, which is the
 * exact failure this tool exists to prevent.
 */
export function renderAgentBlock(r: ReducedRepo, brief?: BriefContext | null): string {
  const out: string[] = [];
  const w = (s = '') => out.push(s);

  // The brief goes first: it is the only part written by something that read
  // the code, and an agent that reads nothing else should still get it.
  if (brief) {
    w(`## What a previous investigation found`);
    w();
    w(
      `Written by an agent that read this codebase at \`${brief.head.slice(0, 12)}\`` +
        `${brief.stale ? ' — **the repository has moved on since; treat this as a starting point, not current truth**' : ''}. ` +
        `These are conclusions from reading, not measurements. The measured facts are below them.`,
    );
    w();
    w(brief.markdown.trim());
    w();
    w(`---`);
  }

  w(`## Repository map`);
  w();
  w(
    `Derived from git at \`${r.stamp.head.slice(0, 12)}\`${r.stamp.branch ? ` on \`${r.stamp.branch}\`` : ''} — ` +
      `${plural(r.overview.trackedFiles, 'tracked file')}, ${plural(r.overview.commitsAnalysed, 'commit')} analysed. ` +
      `Every statement below was measured, not inferred.`,
  );

  if (r.overview.packages.length > 1) {
    w();
    w(
      `Contains ${r.overview.packages.length} packages: ` +
        `${r.overview.packages.map((p) => `\`${p.path}\` (${p.name ?? 'unnamed'})`).join(', ')}.`,
    );
  }

  const limits = brief ? BRIEFED_LIMITS : AGENT_LIMITS;
  const runnable = r.commands.filter((c) => c.kind !== 'ci').slice(0, limits.commands);
  if (runnable.length) {
    w();
    w(`### Commands`);
    w();
    // The directory matters: in a repository with no root manifest, running
    // these from the repository root does nothing at all.
    for (const c of runnable) {
      w(`- \`${c.command}\`${c.directory ? ` — run in \`${c.directory}/\`` : ''} (${c.kind})`);
    }
  }

  if (r.moduleEdges.length) {
    w();
    w(`### How the directories depend on each other`);
    w();
    w(`\`A → B\` means files in A import files in B. Imports inside one directory are left out.`);
    w();
    for (const e of r.moduleEdges.slice(0, limits.moduleEdges)) {
      w(`- \`${e.from || '(root)'}\` → \`${e.to || '(root)'}\` (${plural(e.files, 'file')})`);
    }
  }

  const bedrock = filesIn(r, 'bedrock', limits.bedrock);
  if (bedrock.length) {
    w();
    w(`### Widely imported, rarely changed`);
    w();
    w(
      `Low churn here means settled, not unused. Counts are imports, not importance — ` +
        `judge severity from the code, not from these numbers.`,
    );
    w();
    for (const f of bedrock) w(`- \`${f.path}\` — imported by ${plural(f.fanIn ?? 0, 'file')}, ${plural(f.commits, 'commit')}`);
  }

  const hot = filesIn(r, 'hot-core', limits.hotCore);
  if (hot.length) {
    w();
    w(`### Widely imported and still changing`);
    w();
    w(`A change to one of these reaches many files at once.`);
    w();
    for (const f of hot) w(`- \`${f.path}\` — imported by ${plural(f.fanIn ?? 0, 'file')}, ${plural(f.commits, 'commit')}`);
  }

  const edge = filesIn(r, 'active-edge', limits.activeEdge);
  if (edge.length) {
    w();
    w(`### Where work is happening now`);
    w();
    for (const f of edge) w(`- \`${f.path}\` — ${plural(f.commits, 'commit')}, ${plural(f.fanIn ?? 0, 'importer')}`);
  }

  if (r.coChange.length) {
    w();
    w(`### Change these together`);
    w();
    w(`Observed from history, not from imports. These files repeatedly move in the same commit.`);
    w();
    for (const c of r.coChange.slice(0, limits.clusters)) {
      w(`- ${c.files.map((f) => `\`${f}\``).join(', ')} — ${plural(c.commits, 'commit')} together`);
    }
  }

  const entries = r.entryPoints.filter((e) => e.tracked).slice(0, 6);
  if (entries.length) {
    w();
    w(`### Entry points`);
    w();
    for (const e of entries) w(`- \`${e.path}\` (${e.field})`);
  }

  w();
  w(`### Not known`);
  w();
  if (r.gaps.length === 0) {
    w(`Nothing was left undetermined in this run.`);
  } else {
    w(`Do not fill these in by assumption — they were not measured:`);
    w();
    for (const g of r.gaps) w(`- ${g.detail}`);
  }

  w();
  w(`Full data: \`.groundtruth/repo.json\`. Regenerate with \`npx groundtruth sync\`.`);

  return out.join('\n');
}

/**
 * The standalone file a person reads to orient themselves.
 *
 * Freer with space than the agent block, and organised as a reading order —
 * what the project is, how to run it, what to read first, what to be careful
 * with — rather than as a reference table.
 */
export function renderOrientation(r: ReducedRepo): string {
  const out: string[] = [];
  const w = (s = '') => out.push(s);

  const title = r.overview.name ?? 'This repository';
  w(`# ${title}${r.overview.version ? ` \`${r.overview.version}\`` : ''}`);
  w();
  w(
    `> Generated by groundtruth from \`${r.stamp.head.slice(0, 12)}\`` +
      `${r.stamp.branch ? ` on \`${r.stamp.branch}\`` : ''}${r.stamp.headDate ? `, committed ${r.stamp.headDate.slice(0, 10)}` : ''}.` +
      `${r.stamp.dirty ? ' The working tree had uncommitted changes, so files on disk may differ.' : ''}`,
  );
  w();
  w(
    `${plural(r.overview.trackedFiles, 'tracked file')}. ${plural(r.overview.commitsAnalysed, 'commit')} analysed` +
      `${r.overview.firstCommitAt ? `, ${r.overview.firstCommitAt} to ${r.overview.lastCommitAt}` : ''}. ` +
      `Mostly ${r.overview.languages.slice(0, 3).map((l) => `${l.ext} (${l.files})`).join(', ')}.`,
  );
  w();
  w(
    `Everything here was derived from the repository itself — git history, imports and manifests. ` +
      `Nothing was guessed. What could not be determined is listed at the end rather than filled in.`,
  );

  if (r.overview.packages.length > 1) {
    w();
    w(`## Packages`);
    w();
    w(`This repository holds ${r.overview.packages.length} packages.`);
    w();
    for (const p of r.overview.packages) {
      w(`- \`${p.path}\` — ${p.name ?? '(unnamed)'}${p.version ? ` \`${p.version}\`` : ''}`);
    }
  }

  const runnable = r.commands.filter((c) => c.kind !== 'ci');
  if (runnable.length) {
    w();
    w(`## Running it`);
    w();
    w(`| Command | Run in | Purpose | Declared in |`);
    w(`| --- | --- | --- | --- |`);
    for (const c of runnable) {
      w(`| \`${c.command}\` | \`${c.directory || '.'}\` | ${c.kind} | ${c.evidence} |`);
    }
  }

  const ci = r.commands.filter((c) => c.kind === 'ci');
  if (ci.length) {
    w();
    w(`### What CI runs`);
    w();
    w(
      `Each block below is one script exactly as CI executes it. Read the source ` +
        `workflow before assuming what a script is for — a workflow may deploy rather ` +
        `than build or test.`,
    );
    for (const c of ci.slice(0, 8)) {
      w();
      w(`From ${c.evidence}:`);
      w();
      w('```sh');
      w(c.command);
      w('```');
    }
  }

  const entries = r.entryPoints.filter((e) => e.tracked);
  if (entries.length) {
    w();
    w(`## Where to start reading`);
    w();
    for (const e of entries) w(`- \`${e.path}\` — declared as \`${e.field}\``);
  }

  if (r.modules.length > 1) {
    w();
    w(`## How it is put together`);
    w();
    w(
      `Each row is a directory, counted from the files directly inside it. The groupings are ` +
        `where the files happen to sit on disk — the dependencies between them are measured, but ` +
        `nothing here verified that a directory is a meaningful unit.`,
    );
    w();
    w(`| Directory | Files | Depended on by | Commits | Last changed |`);
    w(`| --- | --: | --: | --: | --- |`);
    for (const m of r.modules.slice(0, HUMAN_LIMITS.modules)) {
      w(
        `| \`${m.path || '(root)'}\` | ${m.files} | ${m.importedBy} | ${m.commits} | ${m.lastChangedAt ?? '—'} |`,
      );
    }

    if (r.moduleEdges.length) {
      w();
      w(`### What depends on what`);
      w();
      w(
        `Read \`A → B\` as "files in A import files in B". Imports within a single directory are ` +
          `left out; the count is how many separate files carry the dependency.`,
      );
      w();
      for (const e of r.moduleEdges.slice(0, HUMAN_LIMITS.moduleEdges)) {
        w(
          `- \`${e.from || '(root)'}\` → \`${e.to || '(root)'}\` — ${plural(e.files, 'file')}`,
        );
      }
    }
  }

  const sections: Array<[Quadrant, string, string]> = [
    [
      'bedrock',
      'Widely imported, rarely changed',
      'Much of the codebase imports these, yet they have barely been edited — settled rather ' +
        'than abandoned. These are the files a newcomer would otherwise reinvent badly in ' +
        'their first change.',
    ],
    [
      'hot-core',
      'Widely imported and still changing',
      'Both edited often and imported in many places, so a change to one reaches a lot of ' +
        'files at once.',
    ],
    [
      'active-edge',
      'Where work is happening',
      'Changing frequently, with little importing them yet. Usually the current feature work.',
    ],
  ];

  for (const [quadrant, heading, blurb] of sections) {
    const files = filesIn(r, quadrant, HUMAN_LIMITS.perQuadrant);
    if (!files.length) continue;
    w();
    w(`## ${heading}`);
    w();
    w(blurb);
    w();
    w(`| File | Imported by | Commits | Last changed |`);
    w(`| --- | --: | --: | --- |`);
    for (const f of files) {
      w(`| \`${f.path}\` | ${f.fanIn ?? '—'} | ${f.commits} | ${f.lastChangedAt ?? '—'} |`);
    }
    const total = r.overview.quadrantCounts[quadrant];
    if (total > files.length) {
      w();
      w(`${total - files.length} more files fall in this group.`);
    }
  }

  if (r.coChange.length) {
    w();
    w(`## Files that change together`);
    w();
    w(
      `Taken from commit history, not from imports. These files repeatedly change in the same ` +
        `commit, which often marks a feature boundary that the directory structure does not show.`,
    );
    w();
    for (const c of r.coChange.slice(0, HUMAN_LIMITS.clusters)) {
      w(`- **${plural(c.commits, 'commit')} together** — ${c.files.map((f) => `\`${f}\``).join(', ')}`);
    }
  }

  const undeclared = r.externals.filter((e) => !e.declared && !e.builtin);
  if (undeclared.length) {
    w();
    w(`## Imported but not declared`);
    w();
    w(`These packages are imported in code but appear in no manifest.`);
    w();
    for (const e of undeclared.slice(0, 15)) {
      w(`- \`${e.name}\` — imported by ${plural(e.importedBy, 'file')}`);
    }
  }

  w();
  w(`## What this document cannot tell you`);
  w();
  if (r.gaps.length === 0) {
    w(`Nothing was left undetermined in this run.`);
  } else {
    w(`Being explicit about the gaps is part of being ground truth.`);
    w();
    for (const g of r.gaps) {
      w(`- **${g.kind}**${g.count !== undefined ? ` (${g.count})` : ''} — ${g.detail}`);
    }
  }

  w();
  w(`---`);
  w();
  w(
    `Regenerate with \`npx groundtruth sync\`. Check whether it has gone stale with ` +
      `\`npx groundtruth check\`, which fails when the repository has moved past \`${r.stamp.head.slice(0, 12)}\`.`,
  );
  w();

  return out.join('\n');
}

function filesIn(r: ReducedRepo, quadrant: Quadrant, limit: number) {
  return r.files.filter((f) => f.quadrant === quadrant).slice(0, limit);
}

/** `1 commit`, `4 commits`. This text is read by people, so it should read like English. */
function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}
