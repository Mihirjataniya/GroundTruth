export const PLAN_SCHEMA_VERSION = 1;

/** Where an agent's per-phase conclusions are written. */
export const FINDINGS_DIR = '.groundtruth/findings';

/**
 * The standing context for future agent sessions.
 *
 * Separate from ORIENTATION.md because the two have different readers and
 * different budgets: a person reads the orientation once, at their own pace,
 * while this is loaded into every future session and competes with the actual
 * task for context.
 */
export const BRIEF_FILE = '.groundtruth/brief.md';

/**
 * One phase of an investigation.
 *
 * Phases are checkpoints, not conversation: an agent runs them back to back
 * without asking anything. Each writes its conclusions to disk so the next
 * phase can drop the raw material from context, and so a run interrupted
 * halfway resumes instead of starting over.
 */
export interface PlanPhase {
  /** Stable ordering prefix, e.g. '01-core'. Doubles as the findings filename. */
  id: string;
  title: string;
  /**
   * Why this phase exists for *this* repository, stated in terms of what was
   * measured. A generic rationale would mean the phase was not derived.
   */
  rationale: string;
  /** Repo-relative path the agent writes its conclusions to. */
  output: string;
  /** What to do. Imperative, specific, ordered. */
  instructions: string[];
  /**
   * Measured facts the phase works from, pre-formatted.
   *
   * Carried inline so the agent never has to re-derive what stage 1 already
   * knows — that re-derivation is exactly the wasted effort this tool exists
   * to remove.
   */
  evidence: string[];
  /** What the phase's output must answer. */
  questions: string[];
}

export interface InvestigationPlan {
  schemaVersion: number;
  /** Identifies the commit the facts came from, so a stale plan is detectable. */
  stamp: { head: string; branch: string | null; repoName: string | null };
  phases: PlanPhase[];
}
