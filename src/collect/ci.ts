import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { CiJobFact, CiStepFact, CiWorkflowFact, Gap } from '../types.js';

/** CI configs from providers this version detects but does not parse. */
const UNPARSED_CI = [
  '.gitlab-ci.yml',
  '.travis.yml',
  'azure-pipelines.yml',
  'Jenkinsfile',
  'bitbucket-pipelines.yml',
  'cloudbuild.yaml',
];

const MAX_WORKFLOWS = 100;

export interface WorkflowParseResult {
  workflow: CiWorkflowFact | null;
  error: string | null;
}

/**
 * Parse one GitHub Actions workflow into facts.
 *
 * CI is the strongest available evidence of how a project is really built and
 * tested: a README can go stale and a script can be aspirational, but the
 * commands in a green workflow demonstrably work.
 */
export function parseWorkflow(raw: string, workflowPath: string): WorkflowParseResult {
  let doc: unknown;
  try {
    doc = parseYaml(raw);
  } catch (err) {
    return { workflow: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (!isRecord(doc)) return { workflow: null, error: 'workflow is not a YAML mapping' };

  const jobs: CiJobFact[] = [];
  if (isRecord(doc.jobs)) {
    for (const [id, job] of Object.entries(doc.jobs)) {
      if (!isRecord(job)) continue;
      const steps: CiStepFact[] = Array.isArray(job.steps)
        ? job.steps.filter(isRecord).map((s) => ({
            name: str(s.name),
            uses: str(s.uses),
            run: str(s.run),
          }))
        : [];
      jobs.push({
        id,
        name: str(job.name),
        runsOn: scalarOrJoined(job['runs-on']),
        steps,
      });
    }
  }

  return {
    workflow: {
      path: workflowPath.replace(/\\/g, '/'),
      name: str(doc.name),
      triggers: triggerNames(doc),
      jobs,
    },
    error: null,
  };
}

export async function collectWorkflows(
  root: string,
  trackedPaths: string[],
): Promise<{ workflows: CiWorkflowFact[]; unparsed: string[]; gaps: Gap[] }> {
  const gaps: Gap[] = [];

  const workflowPaths = trackedPaths.filter(
    (p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p) && !p.includes('node_modules/'),
  );

  const capped = workflowPaths.slice(0, MAX_WORKFLOWS);
  if (workflowPaths.length > capped.length) {
    gaps.push({
      kind: 'workflows-truncated',
      detail: `Repository has ${workflowPaths.length} workflows; only the first ${MAX_WORKFLOWS} were read.`,
      count: workflowPaths.length - capped.length,
    });
  }

  const workflows: CiWorkflowFact[] = [];
  const unreadable: string[] = [];

  for (const p of capped) {
    let raw: string;
    try {
      raw = await readFile(path.join(root, p), 'utf8');
    } catch {
      unreadable.push(p);
      continue;
    }
    const { workflow, error } = parseWorkflow(raw, p);
    if (workflow) workflows.push(workflow);
    else unreadable.push(`${p} (${error})`);
  }

  if (unreadable.length) {
    gaps.push({
      kind: 'workflow-unreadable',
      detail: `Could not read or parse: ${unreadable.slice(0, 5).join(', ')}${unreadable.length > 5 ? ', …' : ''}`,
      count: unreadable.length,
    });
  }

  const unparsed = trackedPaths.filter((p) => {
    const base = path.posix.basename(p);
    return !p.includes('node_modules/') && (UNPARSED_CI.includes(base) || p.startsWith('.circleci/'));
  });
  if (unparsed.length) {
    gaps.push({
      kind: 'ci-unsupported',
      detail: `CI configuration this version does not parse was found (${[...new Set(unparsed.map((p) => path.posix.basename(p)))].join(', ')}). Build and test commands defined there are not reflected in the output.`,
      count: unparsed.length,
    });
  }

  return { workflows, unparsed, gaps };
}

/**
 * Read the `on:` trigger list.
 *
 * YAML 1.1 treats a bare `on` as the boolean true, and some parsers still do.
 * The `yaml` package follows 1.2 where it stays a string, but a workflow that
 * came through a 1.1 parser upstream can leave a `true` key behind — so both
 * are checked rather than silently reporting no triggers.
 */
function triggerNames(doc: Record<string, unknown>): string[] {
  const on = doc.on ?? doc['true'] ?? (doc as Record<string, unknown>)[String(true)];
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on.filter((v): v is string => typeof v === 'string');
  if (isRecord(on)) return Object.keys(on);
  return [];
}

function scalarOrJoined(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const items = value.filter((v): v is string => typeof v === 'string');
    return items.length ? items.join(', ') : null;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}
