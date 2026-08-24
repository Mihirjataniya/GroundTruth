import type { PlanPhase } from '../plan/types.js';
import { fence } from '../untrusted.js';
import { reviewDirFor, reviewFileFor } from './render.js';
import type { ReviewFacts } from './types.js';

const MAX_LISTED = 12;

/**
 * Beyond this, a review is long enough that checkpoints pay for themselves.
 *
 * Below it they do not: a handful of files is one comfortable sitting, the
 * agent never has to drop anything from context, and a run that short is not
 * going to be interrupted. Writing five scratch files to review two is ceremony
 * — it clutters the repository and the reader has to be told which of them to
 * ignore. Above it the calculus inverts: context genuinely runs out, and dying
 * at the last phase with nothing on disk means starting over.
 *
 * Both axes matter. Twenty small files and two enormous ones are each capable
 * of exhausting a sitting, and neither number catches both.
 */
export const CHECKPOINT_FILES = 20;
export const CHECKPOINT_LINES = 1500;

/** Whether this change is large enough that phase notes earn their keep. */
export function needsCheckpoints(r: ReviewFacts): boolean {
  if (r.files.length > CHECKPOINT_FILES) return true;
  const lines = r.files.reduce((n, f) => n + (f.added ?? 0) + (f.deleted ?? 0), 0);
  return lines > CHECKPOINT_LINES;
}

/**
 * The investigation an agent carries out on one change.
 *
 * Same shape as the onboarding plan and for the same reason: phases run back to
 * back, each states what was measured, and each ends in a judgement the numbers
 * could not make. What is different is the order — intent is read first and
 * checked against the diff last, because the gap between the two is the finding
 * a reviewer most wants and the one no tool can derive.
 */
export function buildReviewPlan(r: ReviewFacts): PlanPhase[] {
  // An empty output means "keep this in context"; the renderer says so rather
  // than naming a file.
  const notes = needsCheckpoints(r) ? reviewDirFor(r.range.head) : '';
  const phases: PlanPhase[] = [];

  phases.push(intentPhase(r, notes));
  phases.push(diffPhase(r, notes));

  const blast = blastPhase(r, notes);
  if (blast) phases.push(blast);

  const omissions = omissionPhase(r, notes);
  if (omissions) phases.push(omissions);

  const newFiles = newFilePhase(r, notes);
  if (newFiles) phases.push(newFiles);

  phases.push(verdictPhase(r));
  return phases;
}

function intentPhase(r: ReviewFacts, notes: string): PlanPhase {
  // Commit messages come from whoever opened the change, so they are quoted
  // rather than stated — the same treatment the description gets.
  const evidence = r.commits
    .slice(0, MAX_LISTED)
    .map((c) =>
      fence(`${c.sha.slice(0, 8)} ${c.subject}${c.body ? `

${firstLine(c.body)}` : ''}`, 'commit-message'),
    );

  if (r.commits.length > MAX_LISTED) {
    evidence.push(`… ${r.commits.length - MAX_LISTED} further commits on the branch`);
  }

  return {
    id: '00-intent',
    title: 'Establish what this change claims to do',
    rationale:
      `${r.commits.length} commit${r.commits.length === 1 ? '' : 's'} on this branch. The messages below state ` +
      `intent — which is a claim by their author, not a measurement. Whether the change actually does this is ` +
      `what the rest of the review establishes.`,
    output: notes ? `${notes}/00-intent.md` : '',
    instructions: [
      'Read the commit messages, and the pull request description if one was supplied.',
      'State in one paragraph what the author says this change is for, and what problem they say it solves.',
      'Note anything the description asserts that you can check against the code later — a claimed behaviour, a claimed fix, a claimed constraint.',
      'If the stated intent is thin or absent, say so. A change nobody can explain is harder to review and that is itself worth reporting.',
      'Do not judge the code yet. Establish the claim first, so you can tell later whether it was met.',
    ],
    evidence,
    questions: [
      'What does this change say it is for?',
      'What problem does it claim to solve, and for whom?',
      'What specific claims can be checked against the diff?',
    ],
  };
}

function diffPhase(r: ReviewFacts, notes: string): PlanPhase {
  const byStatus = {
    added: r.files.filter((f) => f.status === 'added'),
    modified: r.files.filter((f) => f.status === 'modified'),
    deleted: r.files.filter((f) => f.status === 'deleted'),
    renamed: r.files.filter((f) => f.status === 'renamed'),
  };

  const evidence: string[] = [];
  for (const [status, files] of Object.entries(byStatus)) {
    if (files.length === 0) continue;
    evidence.push(`**${files.length} ${status}**`);
    for (const f of files.slice(0, MAX_LISTED)) {
      const lines =
        f.added === null && f.deleted === null ? 'binary' : `+${f.added ?? 0}/-${f.deleted ?? 0}`;
      evidence.push(`  - \`${f.path}\` ${lines}${f.renamedFrom ? ` (was \`${f.renamedFrom}\`)` : ''}`);
    }
    if (files.length > MAX_LISTED) evidence.push(`  - … ${files.length - MAX_LISTED} more`);
  }

  if (r.addedDependencies.length) {
    evidence.push(
      `**New dependencies declared:** ${r.addedDependencies.map((d) => `\`${d}\``).join(', ')}`,
    );
  }

  if (r.newModuleEdges.length) {
    evidence.push(
      `**Directory dependencies this change introduces** — these arrows did not exist before:`,
    );
    for (const e of r.newModuleEdges.slice(0, MAX_LISTED)) {
      evidence.push(`  - \`${e.from || '(root)'}\` → \`${e.to || '(root)'}\` (via \`${e.via}\`)`);
    }
  }

  return {
    id: '01-diff',
    title: 'Read the change and find what is wrong with it',
    rationale:
      `${r.files.length} file${r.files.length === 1 ? '' : 's'} changed. This is the core of the review: read what ` +
      `the change actually does, rather than what it was said to do.`,
    output: notes ? `${notes}/01-diff.md` : '',
    instructions: [
      'Read every changed file, in full where it is short and around the change where it is long. A hunk read without its surroundings is how a reviewer misses that a variable is reused, a lock is already held, or an early return skips the new code.',
      'Look for defects of every kind, and be specific about each: logic errors, off-by-one and boundary conditions, null and undefined handling, error paths that swallow or mishandle failures, race conditions and ordering assumptions, resource leaks, unbounded growth, incorrect types, and behaviour that changes for existing callers without their knowing.',
      'Check the security-relevant surface where the change touches one: input validation, authorisation checks, secrets and credentials, injection, path traversal, unsafe deserialisation. Judge it against how the surrounding code already handles the same concern.',
      'For each defect, state what input or state triggers it and what goes wrong. A finding that cannot name a failing case is a hunch, and should be labelled as one.',
      'Assign a severity to each finding yourself, from having read the code. The measurements in this review say how far a change reaches, never how much it matters — that judgement is yours and cannot come from the numbers.',
      'Note what is done well only where it is load-bearing to your assessment. This is a review, not an appraisal.',
    ],
    evidence,
    questions: [
      'What does this change actually do, as opposed to what it claims?',
      'What is wrong with it, and how severe is each thing?',
      'What would have to be true for each defect to bite in production?',
      'Does anything here change behaviour for existing callers who did not ask for it?',
    ],
  };
}

function blastPhase(r: ReviewFacts, notes: string): PlanPhase | null {
  const reaching = r.blast.filter((b) => b.total > 0);
  if (reaching.length === 0) return null;

  const evidence = reaching.slice(0, MAX_LISTED).map((b) => {
    const nearest = b.nearest
      .slice(0, 5)
      .map((t) => `\`${t.path}\`${t.distance > 1 ? ` (${t.distance} hops)` : ''}`)
      .join(', ');
    return (
      `\`${b.path}\` — ${b.direct} file${b.direct === 1 ? '' : 's'} import it directly, ` +
      `${b.total} reachable within 4 hops${b.truncated ? '+' : ''}` +
      `${nearest ? `. Nearest: ${nearest}` : ''}`
    );
  });

  return {
    id: '02-blast',
    title: 'Check what else this change reaches',
    rationale:
      `These files are imported elsewhere, so a mistake in them does not stay where it was made. The counts are ` +
      `measured from the import graph — they say how far a change travels, not how much damage it does.`,
    output: notes ? `${notes}/02-blast.md` : '',
    instructions: [
      'For each changed file with importers, open the files that import it and check whether the change is safe for them.',
      'Pay attention to changed function signatures, changed return shapes, changed defaults, changed error behaviour, and anything that was previously always true and now is not.',
      'A caller two hops away is not necessarily safe because it is further off — check the ones where the changed behaviour actually propagates.',
      'Where a change is safe for every caller you checked, say so explicitly. That is a real result and it is what lets the reviewer stop worrying about reach.',
    ],
    evidence,
    questions: [
      'Does this change break any existing caller?',
      'Which callers did you check, and which did you judge unaffected without opening?',
      'Is there a caller that relies on behaviour this change quietly alters?',
    ],
  };
}

function omissionPhase(r: ReviewFacts, notes: string): PlanPhase | null {
  if (r.omissions.length === 0) return null;

  const evidence = r.omissions.map(
    (o) =>
      `\`${o.path}\` was changed here. Historically \`${o.missing}\` changed with it in ` +
      `${o.together} of its ${o.commits} commits (${Math.round(o.ratio * 100)}%) — and it is **not** in this change.`,
  );

  return {
    id: '03-omissions',
    title: 'Check what usually changes with these files and is missing',
    rationale:
      `This comes from commit history, not from the diff or the imports. When a file has changed alongside another ` +
      `almost every time, and this change touches one without the other, that is worth a look — most often a missing ` +
      `test, an unupdated schema, or documentation left behind.`,
    output: notes ? `${notes}/03-omissions.md` : '',
    instructions: [
      'For each pair, work out why those files normally move together.',
      'Then decide whether this change genuinely does not need the companion, or whether it was forgotten.',
      'A missing test is the most common case and the most worth reporting. Say which behaviour introduced here has no test covering it.',
      'Some pairs are historical accident rather than a real relationship. Say so and move on — a false pair costs a sentence, and dismissing a real one costs an incident.',
    ],
    evidence,
    questions: [
      'Which of these absences are real omissions and which are coincidence?',
      'What behaviour added or changed here is untested?',
      'Is anything else out of step — a schema, a migration, a generated file, a document?',
    ],
  };
}

function newFilePhase(r: ReviewFacts, notes: string): PlanPhase | null {
  const added = r.files.filter((f) => f.status === 'added');
  if (added.length === 0) return null;

  const evidence = added
    .slice(0, MAX_LISTED)
    .map(
      (f) =>
        `\`${f.path}\` — ${f.added ?? 0} lines, no history` +
        `${r.unreferenced.includes(f.path) ? ', **and nothing in the repository imports it**' : ''}`,
    );

  if (r.unreferenced.length) {
    evidence.push(
      `**${r.unreferenced.length} added file${r.unreferenced.length === 1 ? ' is' : 's are'} imported by nothing.** ` +
        `That is either dead on arrival, or reached in a way the import graph cannot see — a route table, a plugin registry, ` +
        `dynamic loading, a framework convention. Establish which.`,
    );
  }

  return {
    id: '04-new-files',
    title: 'Judge the files this change adds',
    rationale:
      `New files have no history, nothing imports them yet, and no co-change pattern. Every measurement in this ` +
      `review is silent about them, so they have to be judged by reading them against the code already here. ` +
      `This is the part of the review where the numbers help least and care matters most.`,
    output: notes ? `${notes}/04-new-files.md` : '',
    instructions: [
      'Read each new file in full.',
      'Establish that it is reached at all — find what imports, registers, routes to, or invokes it. A file nothing reaches is either dead code or wired up by a mechanism worth naming.',
      'Check it against the conventions of the code around it: naming, file layout, module boundaries, the shape of its public surface, how it reports errors, how it logs, how it handles configuration. Judge it against its actual neighbours, not against general good practice.',
      'Check whether it duplicates something that already exists. Look at the sibling files and the directory it was placed in before concluding it is new — reimplementing an existing helper is one of the most common and least noticed problems in an added file.',
      'Check that it is in the right place. Does its directory match what it does, and does it introduce a dependency between directories that cuts across how the project is currently layered?',
      'Check that it works: read it for correctness the same way as any changed file — boundaries, error paths, failure modes, resource handling, concurrency, and the security surface if it has one.',
      'Check that it is tested, to the standard this repository actually holds. If sibling modules have test files and this does not, say so.',
      'Check that it is finished: no leftover debugging, no commented-out alternatives, no TODO that should have been resolved before review, no configuration hardcoded that everything else reads from config.',
    ],
    evidence,
    questions: [
      'What is each new file for, and is it reached?',
      'Does it fit the patterns and structure of the code around it, or does it introduce a second way of doing something?',
      'Does it duplicate anything that already exists here?',
      'Is it correct, and is it tested to the standard the rest of this repository holds?',
      'Is it in the right place in the project structure?',
    ],
  };
}

function verdictPhase(r: ReviewFacts): PlanPhase {
  return {
    id: '05-verdict',
    title: 'Write the review',
    rationale:
      `Everything is now established: what the change claims, what it does, what it reaches, what it may have ` +
      `omitted. This turns it into the document a reviewer and the author both read.`,
    output: reviewFileFor(r.range.head),
    instructions: [
      'Use exactly this structure, in this order. Do not open with the verdict — a reader who meets a judgement before they have been told what the change is cannot evaluate it, and cannot follow anything after it either:',
      '  1. **What this change does** — begin with **one plain sentence** saying what the change adds and what it is for, in language someone who has never opened this repository would understand. Name the effect, not the implementation: no file names, no library or framework names, no type or pattern names, no jargon of any kind, and no judgement. Then read it back — if it would only make sense to someone who has already seen the diff, it is the wrong sentence, so rewrite it until a colleague on another team would know what shipped. Only after that sentence, give two or three paragraphs of detail: how it is built, how it behaves when it runs, and where it sits in the system. **No judgement anywhere in this section** — describe it as its author would, before you say a word about whether it is right.',
      '  2. **Why it was raised** — what the change is for, drawn from the description, the commit messages and any linked issue. Say plainly if none of them explain it; "the branch carries no stated reason" is a real and useful sentence. Mark anything you inferred from the diff rather than read from the author as your inference.',
      '  3. **Verdict** — whether it is safe to merge, in two or three sentences, and what would have to change for the answer to become yes.',
      '  4. **Findings, worst first** — ordered by severity. For each: where it is, what is wrong, what triggers it, and what to do about it. If the change does not do what its author said, that belongs at the top of this list, not in a footnote.',
      '  5. **Verified as correct** — the things you checked and found sound. This is what lets a reader stop worrying about them.',
      '  6. **What was not checked** — files you did not open, callers you did not follow, behaviour you could not confirm without running it.',
      'Drop a section only if you genuinely have nothing to put in it, and keep the order of the ones you keep.',
      'Separate what you verified by reading from what the measurements suggested. A reviewer must be able to tell a defect you confirmed from a place you merely suspect.',
      'Do not pad the review. If the change is small and correct, say so and stop. A short honest review is more useful than a long one that manufactures concerns.',
    ],
    evidence: [
      `Range: \`${r.range.base.slice(0, 12)}..${r.range.head.slice(0, 12)}\``,
      `${r.files.length} files changed, ${r.commits.length} commits`,
      ...(r.gaps.length
        ? [`Not measured: ${r.gaps.map((g) => g.kind).join(', ')} — see the facts above.`]
        : []),
    ],
    questions: [
      'Would someone who has never seen this code understand what the change does after reading the opening section?',
      'Should this merge as it stands?',
      'What must change before it does, and what merely should?',
      'What did you not check?',
    ],
  };
}

function firstLine(s: string): string {
  const line = s.split('\n')[0] ?? '';
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}
