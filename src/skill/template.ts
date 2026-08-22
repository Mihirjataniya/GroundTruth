/**
 * The skill an agent reads when the user triggers it.
 *
 * This is a prompt, not documentation. It is written to be executed by
 * whichever agent loads it, so it states what to run, what to read, and where
 * the boundaries are — and it puts the boundaries first, because an agent that
 * skims will still catch them.
 *
 * `command` is baked in at install time so the skill works both from a local
 * checkout and from a published package.
 *
 * The body is identical for every agent. Only the frontmatter differs: Claude
 * skills are selected by their description, while Codex prompts and Cursor
 * commands are invoked by filename and treat a YAML block as content to read
 * aloud. One prompt, two envelopes — not two prompts.
 */
export interface RenderSkillOptions {
  /** Emit the YAML frontmatter Claude uses to decide when a skill applies. */
  frontmatter?: boolean;
}

export const SKILL_DESCRIPTION =
  'Understand an unfamiliar repository in one pass. Derives facts from git history, imports and manifests, then works through a generated investigation plan and writes ORIENTATION.md. Use when landing in a codebase you do not know, or when asked to onboard, orient, or explain what a project is and how to run it.';

export function renderSkill(command: string, opts: RenderSkillOptions = {}): string {
  const frontmatter =
    opts.frontmatter === false
      ? ''
      : `---\nname: groundtruth\ndescription: ${SKILL_DESCRIPTION}\n---\n\n`;

  return `${frontmatter}# groundtruth

Turns an unfamiliar repository into one document you can act on, without the
user having to think of the right questions first.

## What this is

\`groundtruth\` derives facts mechanically — churn from git history, fan-in from
imports, commands from manifests and CI. It cannot tell what any file *means*.
You can, by reading. The split matters:

- **The facts are measurements.** Trust the numbers; they came from git and the
  import graph, not from a model.
- **The facts are structural only.** A file imported by twenty others might be
  the auth store or a shared icon component. Nothing in the data distinguishes
  those. Reading them does.
- **Never fill a gap with a plausible guess.** The tool refuses to, and so
  should you. "This was not determined" is a complete and useful answer.

## Running \`onboard\`

When the user triggers \`onboard\` (or asks you to orient yourself in a repo):

1. Run the tool to gather facts and generate the plan:

   \`\`\`sh
   ${command} onboard
   \`\`\`

   This writes \`.groundtruth/repo.json\` (the facts) and \`.groundtruth/plan.md\`
   (your investigation). It reads the repository and writes only inside
   \`.groundtruth/\`. It never calls a model — you are the model.

2. Read \`.groundtruth/plan.md\` and carry out every phase in order.

3. Work straight through without checking in. Only stop if you hit something
   genuinely ambiguous that would change the outcome.

4. Before each phase, check whether its output file already exists. If it does
   and it is complete, skip that phase — a previous run did it. This is what
   makes an interrupted run cheap to resume.

5. After each phase, write your conclusions to that phase's output file, then
   drop the raw material from working memory. Later phases need what you
   concluded, not the file contents you concluded it from.

The final phase writes \`ORIENTATION.md\`. That is the deliverable.

## When you finish

Tell the user what you found, in a few sentences — the shape of the project,
the one or two things that would surprise them, and anything that remains
unknown. Point them at \`ORIENTATION.md\` for the rest.

If any phase could not be completed, say which and why. A partial investigation
that is honest about its edges is useful; one that quietly skipped a phase is
not.

## Running \`pr-review\`

When the user asks you to review a pull request or a branch:

1. Derive what can be measured, and generate the review:

   \`\`\`sh
   ${command} pr-review                # the pull request for the current branch
   ${command} pr-review 1234           # a specific pull request, by number
   ${command} pr-review main..HEAD     # a branch, before it is raised
   \`\`\`

   With no argument it finds the pull request open for the branch you are on,
   falling back to that branch against its default base. Pass a number only
   when reviewing something other than the current branch.

   This writes \`.groundtruth/review/<sha>/plan.md\`. It reads the repository and
   GitHub; it changes no code and calls no model.

   It also adds two lines to the project's \`.gitignore\` so generated reviews
   are not committed. If the user is working on a branch they are about to
   commit from, pass \`--no-gitignore\` and leave their file alone.

2. Read that plan and carry out every phase in order, exactly as with \`onboard\`.

3. The last phase writes \`groundtruth-review-<sha>.md\` — that is the review.

Three things matter more here than anywhere else:

- **Severity is yours.** The blast-radius numbers say how far a change travels,
  never how much damage it does. A widely imported icon component and a widely
  imported auth store score identically. Decide severity by reading the code.
- **The description is a claim.** It says why the change was raised. The diff
  says what it does. Where they disagree, that is the headline finding.
- **Say what you did not check.** A review that quietly skipped the callers is
  worse than one that admits it stopped.

## Other commands

- \`${command} plan\` — regenerate the investigation plan only
- \`${command} sync\` — write the fact summary into the project's agent files
  (\`CLAUDE.md\` and \`AGENTS.md\` by default; \`--preset cursor|copilot|windsurf\`
  or a \`targets\` list in \`.groundtruth.json\` points it elsewhere)
- \`${command} check\` — exit non-zero when the generated files no longer match HEAD

## Costs and limits

Reading a shortlist of fifteen files and several feature groups takes real
context. On a large repository, expect the investigation to be the bulk of a
session. The phase checkpoints exist precisely so that running out part-way
costs you one phase, not the whole run.
`;
}
