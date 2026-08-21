import path from 'node:path';
import type { CollectResult, Gap } from '../types.js';
import { computeCoChange } from './cochange.js';
import { deriveCommands } from './commands.js';
import { summariseDocs } from './docs.js';
import { computeFileMetrics, selectTopFiles } from './metrics.js';
import { computeModules } from './modules.js';
import {
  REDUCE_SCHEMA_VERSION,
  type LanguageSummary,
  type Quadrant,
  type ReducedRepo,
  type ReduceOptions,
} from './types.js';

export * from './types.js';
export { computeCoChange } from './cochange.js';
export { computeModules, moduleOf } from './modules.js';
export { deriveCommands } from './commands.js';
export { computeFileMetrics, percentileRank, quadrantOf, selectTopFiles } from './metrics.js';

const DEFAULTS = {
  topFiles: 200,
  highPercentile: 0.75,
  largeCommitThreshold: 50,
  minCoChangeSupport: 3,
  minCoChangeScore: 0.3,
} as const;

const MAX_EXTERNALS = 60;
const MAX_CLUSTERS = 25;
const MAX_LANGUAGES = 15;

/**
 * Stage 2: compress raw facts into one structured document.
 *
 * This is the interface between the deterministic half of the tool and the
 * generative half. It must be small enough to sit comfortably in a context
 * window, and it must carry the gaps forward — a model handed this document
 * needs to know what is missing as much as it needs to know what is here.
 *
 * Still no model involved. Every number below is arithmetic over stage 1.
 */
export function reduce(
  collected: CollectResult,
  toolVersion: string,
  opts: ReduceOptions = {},
): ReducedRepo {
  const topFiles = opts.topFiles ?? DEFAULTS.topFiles;
  const highPercentile = opts.highPercentile ?? DEFAULTS.highPercentile;
  const largeCommitThreshold = opts.largeCommitThreshold ?? DEFAULTS.largeCommitThreshold;

  const gaps: Gap[] = [...collected.gaps];

  const { metrics, historyOnlyPaths, degenerateAxes } = computeFileMetrics(
    collected,
    highPercentile,
  );
  if (degenerateAxes.length > 0) {
    gaps.push({
      kind: 'crossing-unavailable',
      detail: `Every file scores identically on ${degenerateAxes.join(' and ')}, so that signal separates nothing and no file could be placed in a quadrant. Usually a shallow clone or a repository whose history is a single import commit. Files are still listed with their raw numbers.`,
      count: degenerateAxes.length,
    });
  }
  if (historyOnlyPaths > 0) {
    gaps.push({
      kind: 'history-only-paths',
      detail:
        'Paths appear in history but are not tracked at HEAD, so they were left out of the ranking. They were deleted, or moved in a way rename detection did not follow.',
      count: historyOnlyPaths,
    });
  }

  // Stated as a gap because it is genuinely something the document cannot
  // tell you. An earlier version labelled high fan-in "the highest-risk place
  // to make a mistake", which asserts a consequence nothing here measures: a
  // shared icon component and a shared auth store score identically, and one
  // of them breaking is cosmetic while the other loses a session.
  if (metrics.some((m) => (m.fanIn ?? 0) > 0)) {
    gaps.push({
      kind: 'reach-not-severity',
      detail:
        'Import counts measure how far a change travels, not how much damage it does. A widely imported UI component and a widely imported auth store are indistinguishable here. Judge severity from the code itself.',
    });
  }

  const quadrantCounts: Record<Quadrant, number> = {
    'hot-core': 0,
    bedrock: 0,
    'active-edge': 0,
    periphery: 0,
  };
  for (const m of metrics) if (m.quadrant) quadrantCounts[m.quadrant]++;

  // Modules are rolled up from every file, not from the selection below. A
  // module must be sized by everything in it; counting only the files that
  // survived the budget would report a large quiet directory as a small one.
  const ranked = selectTopFiles(metrics, metrics.length);
  const modules = computeModules(collected, ranked);
  gaps.push(...modules.gaps);

  const selected = selectTopFiles(metrics, topFiles);
  if (selected.length < metrics.length) {
    gaps.push({
      kind: 'files-truncated',
      detail: `${metrics.length} files were ranked; the ${selected.length} most significant are listed, taken per quadrant so low-churn foundation files are not crowded out by busy ones.`,
      count: metrics.length - selected.length,
    });
  }

  const eligible = new Set(collected.files.map((f) => f.path));
  const coChange = computeCoChange(collected.commits, {
    largeCommitThreshold,
    minSupport: opts.minCoChangeSupport ?? DEFAULTS.minCoChangeSupport,
    minScore: opts.minCoChangeScore ?? DEFAULTS.minCoChangeScore,
    eligible,
  });
  gaps.push(...coChange.gaps);

  const clusters = coChange.clusters.slice(0, MAX_CLUSTERS);
  if (coChange.clusters.length > clusters.length) {
    gaps.push({
      kind: 'clusters-truncated',
      detail: `${coChange.clusters.length} co-change clusters were found; the ${MAX_CLUSTERS} strongest are listed.`,
      count: coChange.clusters.length - clusters.length,
    });
  }

  const timestamps = collected.commits.map((c) => c.at).filter((t) => t > 0);
  const rootPkg = collected.tooling.packages.find((p) => p.path === 'package.json');

  // With no manifest at the root there is no package that speaks for the whole
  // repository, so the directory name is used rather than borrowing the
  // identity of one sub-package.
  const repoName = rootPkg?.name ?? path.basename(collected.repo.root) ?? null;

  const packages = [...collected.tooling.packages]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((p) => ({ path: p.path, name: p.name, version: p.version }));

  if (!rootPkg && packages.length > 1) {
    gaps.push({
      kind: 'no-root-manifest',
      detail: `This repository has ${packages.length} packages (${packages.map((p) => p.name ?? p.path).join(', ')}) and no manifest at the root, so it has no single declared name or version. "${repoName}" is the directory name.`,
      count: packages.length,
    });
  }

  return {
    schemaVersion: REDUCE_SCHEMA_VERSION,
    stamp: {
      head: collected.repo.head,
      branch: collected.repo.branch,
      dirty: collected.repo.dirty,
      headDate: collected.repo.headDate,
      toolVersion,
    },
    overview: {
      name: repoName,
      version: rootPkg?.version ?? null,
      packages,
      trackedFiles: collected.files.length,
      commitsAnalysed: collected.commits.length,
      firstCommitAt: timestamps.length ? isoDate(Math.min(...timestamps)) : null,
      lastCommitAt: timestamps.length ? isoDate(Math.max(...timestamps)) : null,
      languages: summariseLanguages(collected),
      quadrantCounts,
    },
    commands: deriveCommands(collected.tooling),
    modules: modules.modules,
    moduleEdges: modules.edges,
    docs: summariseDocs(collected, metrics),
    entryPoints: collected.tooling.packages.flatMap((p) => p.entryPoints),
    files: selected,
    coChange: clusters,
    externals: collected.imports.externals.slice(0, MAX_EXTERNALS).map((e) => ({
      name: e.name,
      importedBy: e.importedBy,
      declared: e.declared,
      builtin: e.builtin,
    })),
    gaps,
  };
}

function summariseLanguages(collected: CollectResult): LanguageSummary[] {
  const byExt = new Map<string, LanguageSummary>();
  for (const file of collected.files) {
    const ext = file.ext || '(none)';
    const entry = byExt.get(ext) ?? { ext, files: 0, bytes: 0 };
    entry.files++;
    entry.bytes += file.bytes ?? 0;
    byExt.set(ext, entry);
  }
  return [...byExt.values()]
    .sort((a, b) => b.files - a.files || a.ext.localeCompare(b.ext))
    .slice(0, MAX_LANGUAGES);
}

function isoDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}
