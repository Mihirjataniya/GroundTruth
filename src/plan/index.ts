import type { ReducedRepo } from '../reduce/types.js';
import {
  assemblePhase,
  briefPhase,
  corePhase,
  docsPhase,
  featurePhase,
  gapPhase,
  setupPhase,
} from './phases.js';
import { FINDINGS_DIR, PLAN_SCHEMA_VERSION, type InvestigationPlan } from './types.js';

export * from './types.js';
export * from './phases.js';

/**
 * Build the investigation an agent should carry out on this repository.
 *
 * Every phase is derived from what was measured, and phases with nothing to
 * work from are dropped rather than emitted empty — a repository with no
 * co-change clusters gets no feature phase, and a plan that asks an agent to
 * investigate nothing wastes its time and teaches it to skim the rest.
 */
export function buildPlan(reduced: ReducedRepo): InvestigationPlan {
  const investigation = [
    // Documentation first: it states intent, and reading it before the code is
    // both how a person onboards and what makes the later phases cheaper.
    docsPhase(reduced),
    corePhase(reduced),
    featurePhase(reduced),
    setupPhase(reduced),
    gapPhase(reduced),
  ].filter((p): p is NonNullable<typeof p> => p !== null);

  return {
    schemaVersion: PLAN_SCHEMA_VERSION,
    stamp: {
      head: reduced.stamp.head,
      branch: reduced.stamp.branch,
      repoName: reduced.overview.name,
    },
    phases: [...investigation, assemblePhase(reduced, investigation), briefPhase()],
  };
}

/**
 * Render the plan as the markdown an agent actually reads.
 *
 * Written as instructions to an agent, not as documentation about a process.
 * The resumption rule is stated first because it is what makes an interrupted
 * run cheap to restart, and an agent that misses it redoes everything.
 */
export function renderPlan(plan: InvestigationPlan): string {
  const out: string[] = [];
  const w = (s = '') => out.push(s);

  w(`# Investigation plan${plan.stamp.repoName ? ` — ${plan.stamp.repoName}` : ''}`);
  w();
  w(
    `Derived from \`${plan.stamp.head.slice(0, 12)}\`` +
      `${plan.stamp.branch ? ` on \`${plan.stamp.branch}\`` : ''}. ` +
      `Carry out the phases below in order.`,
  );
  w();
  w(`## How to run this`);
  w();
  w(`- Work through every phase without stopping to ask. Only ask if you hit something genuinely ambiguous that would change the outcome.`);
  w(`- **Before starting a phase, check whether its output file already exists.** If it does and it is complete, skip that phase — a previous run did it.`);
  w(`- Write each phase's conclusions to its output file before starting the next one, then drop the raw material from working memory. Later phases need your conclusions, not the file contents you drew them from.`);
  w(`- The facts in \`.groundtruth/repo.json\` were derived mechanically from git history, imports and manifests. Treat them as reliable measurements — but they measure structure, never meaning. Nothing in them says what any file is *for*.`);
  w(`- Where a phase hands you a shortlist, the ordering reflects how far a change to that file reaches, not how much it matters. Deciding what matters is your job here.`);
  w();
  w(`Phases: ${plan.phases.map((p) => `\`${p.id}\``).join(' → ')}`);

  for (const phase of plan.phases) {
    w();
    w(`---`);
    w();
    w(`## ${phase.id} — ${phase.title}`);
    w();
    w(phase.rationale);
    w();
    w(`**Write your conclusions to \`${phase.output}\`.**`);
    w();
    w(`### Do`);
    w();
    for (const instruction of phase.instructions) w(`- ${instruction}`);
    w();
    w(`### Answer`);
    w();
    for (const question of phase.questions) w(`- ${question}`);

    if (phase.evidence.length) {
      w();
      w(`### What was measured`);
      w();
      for (const line of phase.evidence) w(line.startsWith('  ') || line.startsWith('**') ? line : `- ${line}`);
    }
  }

  w();
  w(`---`);
  w();
  w(
    `When every phase is done, \`ORIENTATION.md\` is the deliverable. The files in ` +
      `\`${FINDINGS_DIR}/\` are working notes — leave them in place so a later run can resume ` +
      `or a reader can check where a conclusion came from.`,
  );
  w();

  return out.join('\n');
}
