import type { FileMetrics, ReducedRepo } from '../reduce/types.js';
import { BRIEF_FILE, FINDINGS_DIR, type PlanPhase } from './types.js';

/** Files handed to the agent to read. Enough to be representative, few enough to actually read. */
const SHORTLIST = 15;
const MAX_CLUSTERS = 6;
const MAX_COMMANDS = 12;
const MAX_MODULE_EDGES = 20;

/**
 * Phase 0 — read the documentation, and work out how much of it is still true.
 *
 * Documentation is what people increasingly read instead of code, and it is
 * the cheapest possible way to learn what a system is *for* — an intent no
 * amount of static analysis recovers. It is also the thing most likely to be
 * confidently wrong, because nothing fails when a README goes stale.
 *
 * So the commit gap is handed over with each document. A file untouched for
 * two hundred commits is not necessarily wrong, but it is a claim to verify
 * rather than a fact to build on.
 */
export function docsPhase(r: ReducedRepo): PlanPhase | null {
  if (r.docs.length === 0) return null;

  const evidence = r.docs.map((d) => {
    const size = d.bytes === null ? 'size unknown' : `${(d.bytes / 1024).toFixed(1)} KB`;
    if (!d.tracked) {
      return `\`${d.path}\` — ${size}, **not tracked by git**, so it has no history and no drift can be measured`;
    }
    const drift =
      d.commitsSince === 0
        ? 'current with the latest commit'
        : `${d.commitsSince} commit${d.commitsSince === 1 ? '' : 's'} have landed since it was last edited`;
    return `\`${d.path}\` — ${size}${d.lastChangedAt ? `, last edited ${d.lastChangedAt}` : ''}, ${drift}`;
  });

  return {
    id: '00-docs',
    title: 'Read the documentation and judge how much of it still holds',
    rationale:
      `${r.docs.length} document${r.docs.length === 1 ? '' : 's'} were found. Documentation states intent, which no ` +
      `amount of static analysis recovers — and it also goes stale silently, because nothing breaks ` +
      `when it does. The commit count beside each one is how far the code has moved since it was written.`,
    output: `${FINDINGS_DIR}/00-docs.md`,
    instructions: [
      'Read these in the order given. They are ordered by how likely they are to be worth reading, which is a guess about where to spend attention — not a claim that the ones at the top are correct.',
      'For each, record what it claims about the project: what it is for, how it is structured, how it is run.',
      'Treat every claim as unverified. A document with a large commit gap is the most likely to describe something that no longer exists.',
      'Where a document contradicts what you later find in the code, the code wins — and note the contradiction, because a wrong document actively misleads the next person.',
      'Some will turn out to be boilerplate — a framework-generated README, a scaffolded template, a stray note. Say so in one line and move on.',
      'Carry anything about setup, deployment, or environment into the setup phase rather than resolving it here.',
    ],
    evidence,
    questions: [
      'What does the project say it is for?',
      'Which documents are current, which are stale, and which are boilerplate?',
      'What do they claim that you should verify against the code later?',
      'Is there something important they describe that you would not have found by reading code?',
    ],
  };
}

/**
 * Phase 1 — read the files with the most structural reach.
 *
 * The shortlist is ordered by reach and explicitly not by importance. Import
 * counts cannot tell a shared icon component from a config module that holds
 * the database URL: on one real repository those two scored 26 and 20
 * importers with zero internal imports each, structurally identical and
 * completely different in consequence. Only reading them separates the two,
 * which is precisely the job being handed over here.
 */
export function corePhase(r: ReducedRepo): PlanPhase | null {
  // `fanIn === null` means no language pack claims the file, so it is not
  // source this phase can reason about. Without this, a lockfile — thousands
  // of generated lines, top of every churn ranking — lands on a shortlist an
  // agent is told to read carefully.
  const source = r.files.filter((f) => f.fanIn !== null);
  const byReach = [...source]
    .filter((f) => (f.fanIn ?? 0) > 0)
    .sort((a, b) => (b.fanIn ?? 0) - (a.fanIn ?? 0));
  const byChurn = [...source].sort((a, b) => b.commits - a.commits);

  const picked = new Map<string, FileMetrics>();
  for (const f of byReach.slice(0, SHORTLIST)) picked.set(f.path, f);
  for (const f of byChurn.slice(0, 6)) picked.set(f.path, f);
  const shortlist = [...picked.values()].sort((a, b) => (b.fanIn ?? 0) - (a.fanIn ?? 0));

  if (shortlist.length === 0) return null;

  return {
    id: '01-core',
    title: 'Read the structurally central files',
    rationale:
      `Of ${r.overview.trackedFiles} tracked files, these ${shortlist.length} are either imported ` +
      `by the most other files or changed the most often. That makes them worth reading first — ` +
      `it does not make them important. Import counts measure reach, not consequence.`,
    output: `${FINDINGS_DIR}/01-core.md`,
    instructions: [
      'Read each file below. Do not infer what a file does from its name or path.',
      'For each one, record in a sentence or two what it actually contains, and whether breaking it would be cosmetic, systemic, or neither.',
      'Some of these will turn out to be unremarkable — shared presentational components, barrel files, type-only modules. Say so plainly; that is a useful finding, not a failure.',
      'If a file turns out to be central in a way the numbers did not show, note that too, along with what gave it away.',
    ],
    evidence: [
      ...moduleEvidence(r),
      ...shortlist.map(
        (f) =>
          `\`${f.path}\` — imported by ${f.fanIn ?? '?'}, imports ${f.fanOut ?? '?'} internal ` +
          `file${f.fanOut === 1 ? '' : 's'}, ${f.commits} commit${f.commits === 1 ? '' : 's'}` +
          `${f.lastChangedAt ? `, last changed ${f.lastChangedAt}` : ''}`,
      ),
    ],
    questions: [
      'Which of these hold real logic, and which are shared plumbing or presentation?',
      'Which would a newcomer most need to read before making their first change, and why?',
      'Did any file contradict what its import count suggested?',
      ...(r.moduleEdges.length
        ? [
            'What is each directory in the dependency map actually for — in the words someone on this project would use, not its folder name?',
            'Does the dependency map match how the code is really layered, or does it cut across it?',
          ]
        : []),
    ],
  };
}

/**
 * Phase 2 — name the features that co-change reveals.
 *
 * These groupings come from commit history, so they cut across the directory
 * tree and across the import graph. Files that change together but never
 * import each other are invisible to any static analysis, and are usually the
 * clearest evidence of where a feature actually lives.
 */
export function featurePhase(r: ReducedRepo): PlanPhase | null {
  const clusters = r.coChange.slice(0, MAX_CLUSTERS);
  if (clusters.length === 0) return null;

  const evidence: string[] = [];
  let groups = 0;
  for (const cluster of clusters) {
    // Lockfiles genuinely do co-change — they move with every dependency
    // bump — so the fact is real and stays in the data. It just makes a poor
    // reading assignment: nothing about a feature is learned from a
    // machine-generated dependency tree.
    const readable = cluster.files.filter((f) => !isGenerated(f));
    const dropped = cluster.files.length - readable.length;
    if (readable.length < 2) continue;

    groups++;
    evidence.push(
      `**Group ${groups}** — changed together in ${cluster.commits} commit${cluster.commits === 1 ? '' : 's'} (overlap ${cluster.strength})` +
        `${dropped > 0 ? `, plus ${dropped} generated file${dropped === 1 ? '' : 's'} not worth reading` : ''}:`,
    );
    for (const file of readable) evidence.push(`  - \`${file}\``);
  }

  if (groups === 0) return null;

  return {
    id: '02-features',
    title: 'Name the features these file groups represent',
    rationale:
      `${r.coChange.length} group${r.coChange.length === 1 ? '' : 's'} of files repeatedly change in the same commit. ` +
      `This comes from git history, not imports, so these groupings survive files being in different ` +
      `directories or never importing one another — often the clearest signal of where a feature lives.`,
    output: `${FINDINGS_DIR}/02-features.md`,
    instructions: [
      'For each group, read enough of the files to say what capability they collectively implement.',
      'Give each group a name a developer on this project would recognise, not a generic one.',
      'Identify the entry point into each feature — the file where a request, event, or user action first reaches it.',
      'A group may turn out to be an artefact rather than a feature — a formatting sweep, a rename, a dependency bump touching many files at once. Say so and move on.',
    ],
    evidence,
    questions: [
      'What is each group actually for?',
      'Where does control enter each feature?',
      'Do any two groups turn out to be the same feature seen twice?',
      'Is any obvious feature of this project missing from these groups entirely?',
    ],
  };
}

/**
 * The dependency map, as evidence the core phase reads before the files.
 *
 * Handed over first because it is the cheapest orientation available: a dozen
 * lines that say how the project is arranged, where a shortlist of files says
 * only which of them are busy. An agent that reads the files without it has to
 * infer the layering from fifteen separate reads.
 */
function moduleEvidence(r: ReducedRepo): string[] {
  if (r.moduleEdges.length === 0) return [];

  const out = [
    `**How the directories depend on each other** — \`A → B\` means files in A import files in B. ` +
      `Directories are just where files sit on disk; whether each is a meaningful unit is one of the things to work out.`,
  ];
  for (const e of r.moduleEdges.slice(0, MAX_MODULE_EDGES)) {
    out.push(`  - \`${e.from || '(root)'}\` → \`${e.to || '(root)'}\` (${e.files} file${e.files === 1 ? '' : 's'})`);
  }
  if (r.moduleEdges.length > MAX_MODULE_EDGES) {
    out.push(`  - … ${r.moduleEdges.length - MAX_MODULE_EDGES} further dependencies, in \`.groundtruth/repo.json\``);
  }
  return out;
}

/** Machine-generated dependency trees. Real files, real history, nothing to learn by reading. */
const GENERATED = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'Cargo.lock',
  'poetry.lock',
  'composer.lock',
  'Gemfile.lock',
  'go.sum',
]);

function isGenerated(path: string): boolean {
  return GENERATED.has(path.split('/').pop() ?? '');
}

/**
 * Phase 3 — establish how the project is actually run.
 *
 * Commands and manifests are derived, but what they *need* to succeed is not:
 * environment variables, services, credentials and build order are almost
 * never declared anywhere a parser can reach.
 */
export function setupPhase(r: ReducedRepo): PlanPhase | null {
  const evidence: string[] = [];

  if (r.overview.packages.length > 1) {
    evidence.push(
      `This repository contains ${r.overview.packages.length} packages: ` +
        `${r.overview.packages.map((p) => `\`${p.path}\` (${p.name ?? 'unnamed'})`).join(', ')}.`,
    );
  }

  const runnable = r.commands.filter((c) => c.kind !== 'ci').slice(0, MAX_COMMANDS);
  for (const c of runnable) {
    evidence.push(
      `\`${c.command}\`${c.directory ? ` — run in \`${c.directory}/\`` : ''} (${c.kind}; from ${c.evidence})`,
    );
  }

  const ci = r.commands.filter((c) => c.kind === 'ci');
  if (ci.length) {
    evidence.push(
      `CI runs ${ci.length} script${ci.length === 1 ? '' : 's'}; the first is from ${ci[0]!.evidence}.`,
    );
  }

  const entries = r.entryPoints.filter((e) => e.tracked);
  for (const e of entries) evidence.push(`Declared entry point: \`${e.path}\` (${e.field})`);

  const undeclared = r.externals.filter((e) => !e.declared && !e.builtin);
  if (undeclared.length) {
    evidence.push(
      `Imported but declared in no manifest: ${undeclared.map((e) => `\`${e.name}\``).join(', ')}.`,
    );
  }

  if (evidence.length === 0) return null;

  return {
    id: '03-setup',
    title: 'Work out how to actually run this',
    rationale:
      `The commands below were read out of manifests and CI config, so they are real. What they ` +
      `require in order to succeed was not measured — environment variables, running services, ` +
      `credentials and build order are rarely declared anywhere a parser can see them.`,
    output: `${FINDINGS_DIR}/03-setup.md`,
    instructions: [
      'Determine the order a newcomer should run these commands in to get from a fresh clone to a running system.',
      'Find what each one needs that is not in the list: environment variables, config files, databases, external services, credentials.',
      'Look for `.env.example` files, README setup sections, Docker or compose files, and CI setup steps — and say which of them are current and which have gone stale.',
      'Note anything that will fail on a fresh machine, and what the fix is.',
      'Do not run install, build, or test commands to find this out unless the user asked you to — read the configuration instead.',
    ],
    evidence,
    questions: [
      'What is the exact sequence from clone to running?',
      'What must exist outside the repository for it to work?',
      'Which entry point should someone read first to follow a request through the system?',
    ],
  };
}

/**
 * Phase 4 — close the gaps the deterministic pass could not.
 *
 * Every gap is a place the tool stopped rather than guessed. An agent can read
 * the file a parser could not, so these are handed over directly rather than
 * left as caveats at the bottom of a document.
 */
export function gapPhase(r: ReducedRepo): PlanPhase | null {
  const actionable = r.gaps.filter((g) => !SKIP_GAPS.has(g.kind));
  if (actionable.length === 0) return null;

  return {
    id: '04-gaps',
    title: 'Investigate what static analysis could not determine',
    rationale:
      `The deterministic pass recorded ${actionable.length} thing${actionable.length === 1 ? '' : 's'} it could not work out ` +
      `rather than guessing. Each one is something you can read directly.`,
    output: `${FINDINGS_DIR}/04-gaps.md`,
    instructions: [
      'Take each gap below and resolve it by reading the relevant files.',
      'Where a manifest went unparsed, read it and report what it declares — dependencies, scripts, entry points.',
      'Where imports went unresolved, check whether the target genuinely does not exist (a real bug in the codebase) or exists somewhere the resolver could not follow.',
      'If a gap cannot be resolved by reading either, say so and say why. Leaving it open is correct; inventing an answer is not.',
    ],
    evidence: actionable.map((g) => `**${g.kind}**${g.count !== undefined ? ` (${g.count})` : ''} — ${g.detail}`),
    questions: [
      'What did each gap turn out to be?',
      'Did any of them reveal a real problem in the codebase rather than a limitation of the analysis?',
      'What remains genuinely unknown after investigating?',
    ],
  };
}

/**
 * Gaps that describe the analysis rather than the repository. Handing an agent
 * "the crossing was withheld because churn had no spread" gives it nothing to
 * investigate — that is a fact about the tool, not about the code.
 */
const SKIP_GAPS = new Set([
  'reach-not-severity',
  'files-truncated',
  'clusters-truncated',
  'crossing-unavailable',
  'history-only-paths',
  'dirty-worktree',
  'cochange-large-commits-skipped',
]);

/**
 * Phase 5 — write the document.
 *
 * The structure is fixed here rather than left to the agent, so the output is
 * the same shape on every repository and every run. What goes *in* each
 * section is the agent's to decide; the skeleton is not.
 */
export function assemblePhase(r: ReducedRepo, phases: PlanPhase[]): PlanPhase {
  return {
    id: '05-orientation',
    title: 'Write the orientation document',
    rationale:
      `Everything needed is now on disk: measured facts in \`.groundtruth/repo.json\`, and your ` +
      `conclusions in \`${FINDINGS_DIR}/\`. This phase turns them into the single document a newcomer reads.`,
    output: 'ORIENTATION.md',
    instructions: [
      `Read every file in \`${FINDINGS_DIR}/\` before writing.`,
      'Write for a competent engineer who has never seen this codebase and wants to be productive today.',
      'Use this structure, dropping any section you genuinely have nothing to say about:',
      '  1. **What this is** — what the project does, in a paragraph. Not what the files are.',
      '  2. **How to run it** — the exact sequence from clone to running, including prerequisites.',
      '  3. **How it is put together** — the main pieces and how they relate.',
      '  4. **The features** — what each does and where it lives.',
      '  5. **Where to start reading** — a short ordered list, with a reason for each.',
      '  6. **Watch out for** — anything surprising, fragile, or stale that you found.',
      '  7. **Still unknown** — what remains undetermined, from the gaps and your own investigation.',
      'Attribute claims to their source. A measured number came from static analysis; a judgement about what code does came from you reading it. Keep those distinguishable.',
      'Never fill a gap with a plausible guess. "This was not determined" is a valid and useful sentence.',
    ],
    evidence: [
      `Facts: \`.groundtruth/repo.json\` (${r.overview.trackedFiles} files, ${r.overview.commitsAnalysed} commits analysed)`,
      ...phases.map((p) => `Your findings: \`${p.output}\``),
    ],
    questions: [
      'Would someone who read only this document be able to make a correct first change?',
      'Is every claim in it either measured or something you verified by reading?',
    ],
  };
}

/**
 * Final phase — write the standing brief for future sessions.
 *
 * Without this the investigation is thrown away. An agent works out that a
 * config module is the inventory of every external service, writes it into a
 * document for humans, and then the next session opens with a table of import
 * counts and is told to go judge the code for itself — re-deriving what is
 * already known, at full cost, every time.
 *
 * This is deliberately not the orientation document. That one is read once by
 * a person; this is loaded into every future session and competes with the
 * actual task for context, so it is ruthlessly short and written for a machine.
 */
export function briefPhase(): PlanPhase {
  return {
    id: '06-brief',
    title: 'Write the standing brief for future sessions',
    rationale:
      `Everything you have concluded is currently in files nobody loads automatically. This phase ` +
      `condenses it into the one file that gets injected into every future agent session in this ` +
      `repository, so the next session starts knowing what you found instead of re-deriving it.`,
    output: BRIEF_FILE,
    instructions: [
      'Write for an agent about to do unrelated work in this repository — not for a person, and not as a summary of your investigation.',
      'Keep it under about 400 words. It is loaded into every session and spends context that the actual task needs. Cut anything a competent agent would work out in one file read.',
      'Include, as briefly as each deserves: what the project is; the pieces and how they connect; the handful of files that genuinely matter and what each actually is; where each feature lives; what is needed to run it; and any trap that would cost someone an hour.',
      'State conclusions, not evidence. Name the file and say what it actually holds or does; leave out the reading and reasoning that got you there.',
      'Do not restate the measured numbers. Import counts and churn are already injected alongside this from the fact data; repeating them wastes the budget twice.',
      'Mark anything you inferred but did not verify, and anything still unknown. A future session must be able to tell what was checked from what was assumed.',
    ],
    evidence: [
      `Your conclusions: \`${FINDINGS_DIR}/\``,
      `The document you just wrote: \`ORIENTATION.md\``,
      `This brief is embedded into \`CLAUDE.md\` and \`AGENTS.md\` by \`groundtruth sync\`.`,
    ],
    questions: [
      'Would an agent that read only this brief avoid the mistakes you nearly made?',
      'Is every line worth the context it costs in every future session?',
    ],
  };
}
