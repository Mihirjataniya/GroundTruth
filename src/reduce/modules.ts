import path from 'node:path';
import { packForExtension } from '../lang/index.js';
import type { CollectResult, Gap } from '../types.js';
import type { FileMetrics, ModuleEdge, ModuleFact } from './types.js';

/** Modules carried into the document. The rest are counted, not listed. */
const MAX_MODULES = 40;
/** Dependencies carried into the document. */
const MAX_EDGES = 80;
/** Members named per module, enough to recognise it without listing it twice. */
const TOP_FILES = 4;

/** The directory a file belongs to. '' is the repository root. */
export function moduleOf(filePath: string): string {
  const dir = path.posix.dirname(filePath);
  return dir === '.' ? '' : dir;
}

interface Accumulator {
  files: number;
  sourceFiles: number;
  commits: Set<string>;
  authors: Set<string>;
  lastAt: number;
  topFiles: string[];
}

/**
 * Roll file-level facts up to the directories that hold them.
 *
 * Nothing new is measured here. Every number is something already derived for
 * a file, summed one level up — and the point of doing it is the edges: an
 * import graph of two hundred files is unreadable, while the same graph with
 * each file replaced by its directory is the shape of the project, and fits on
 * a screen.
 *
 * `metrics` must already be ordered by significance; the top files named for
 * each module are simply the first of its members encountered.
 */
export function computeModules(
  collected: CollectResult,
  metrics: FileMetrics[],
): { modules: ModuleFact[]; edges: ModuleEdge[]; gaps: Gap[] } {
  const gaps: Gap[] = [];
  const acc = new Map<string, Accumulator>();

  const entry = (module: string): Accumulator => {
    let e = acc.get(module);
    if (!e) {
      e = { files: 0, sourceFiles: 0, commits: new Set(), authors: new Set(), lastAt: 0, topFiles: [] };
      acc.set(module, e);
    }
    return e;
  };

  const moduleByFile = new Map<string, string>();
  for (const file of collected.files) {
    const module = moduleOf(file.path);
    moduleByFile.set(file.path, module);
    const e = entry(module);
    e.files++;
    if (packForExtension(file.ext) !== null) e.sourceFiles++;
  }

  // Commits and authors are counted over the module, not summed over its
  // files. A commit touching three files in one directory is one commit to
  // that directory, and summing would report a module as three times as busy
  // as it is purely for being made of several files.
  for (const commit of collected.commits) {
    const touched = new Set<string>();
    for (const change of commit.files) {
      const module = moduleByFile.get(change.path);
      if (module !== undefined) touched.add(module);
    }
    for (const module of touched) {
      const e = entry(module);
      e.commits.add(commit.sha);
      e.authors.add(commit.authorEmail);
      if (commit.at > e.lastAt) e.lastAt = commit.at;
    }
  }

  for (const metric of metrics) {
    const e = acc.get(moduleOf(metric.path));
    if (e && e.topFiles.length < TOP_FILES) e.topFiles.push(metric.path);
  }

  const { edges, dropped } = rollUpEdges(collected, moduleByFile);

  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const edge of edges) {
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
    outgoing.set(edge.from, (outgoing.get(edge.from) ?? 0) + 1);
  }

  const all: ModuleFact[] = [...acc.entries()].map(([modulePath, e]) => ({
    path: modulePath,
    files: e.files,
    sourceFiles: e.sourceFiles,
    commits: e.commits.size,
    authors: e.authors.size,
    lastChangedAt: e.lastAt > 0 ? isoDate(e.lastAt) : null,
    importedBy: incoming.get(modulePath) ?? 0,
    imports: outgoing.get(modulePath) ?? 0,
    topFiles: e.topFiles,
  }));

  all.sort(compareModules);

  const modules = all.slice(0, MAX_MODULES);
  if (all.length > modules.length) {
    gaps.push({
      kind: 'modules-truncated',
      detail: `${all.length} directories hold files; the ${MAX_MODULES} most depended-upon are listed.`,
      count: all.length - modules.length,
    });
  }

  const kept = edges.slice(0, MAX_EDGES);
  if (edges.length > kept.length) {
    gaps.push({
      kind: 'module-edges-truncated',
      detail: `${edges.length} dependencies between directories were found; the ${MAX_EDGES} carrying the most files are listed.`,
      count: edges.length - kept.length,
    });
  }

  if (edges.length > 0) {
    gaps.push({
      kind: 'modules-are-directories',
      detail:
        'Modules here are directories, grouped because the files sit together on disk — not because anything verified they belong together. A project that organises by feature rather than by layer will produce groupings that do not match how its authors think about it. The dependencies between them are measured; the grouping is a convention.',
      count: dropped,
    });
  }

  return { modules, edges: kept, gaps };
}

/**
 * Replace both ends of every import edge with the directory holding it.
 *
 * Edges that then point at their own module are dropped: a file importing its
 * neighbour says nothing about how the project fits together, and those edges
 * are the majority on any real repository.
 */
function rollUpEdges(
  collected: CollectResult,
  moduleByFile: Map<string, string>,
): { edges: ModuleEdge[]; dropped: number } {
  // Counted per distinct source *file*, so one file importing six things from
  // the same module counts once — otherwise a barrel import would outweigh a
  // dependency that six separate files genuinely have.
  const contributors = new Map<string, Set<string>>();
  let dropped = 0;

  for (const edge of collected.imports.edges) {
    const from = moduleByFile.get(edge.from);
    const to = moduleByFile.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (from === to) {
      dropped++;
      continue;
    }
    const key = `${from}\0${to}`;
    const set = contributors.get(key) ?? new Set<string>();
    set.add(edge.from);
    contributors.set(key, set);
  }

  const edges: ModuleEdge[] = [...contributors.entries()].map(([key, files]) => {
    const sep = key.indexOf('\0');
    return { from: key.slice(0, sep), to: key.slice(sep + 1), files: files.size };
  });

  edges.sort(
    (a, b) => b.files - a.files || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  );

  return { edges, dropped };
}

/**
 * Order modules, most significant first.
 *
 * Led by how many other modules depend on this one, for the same reason the
 * file ranking leads bedrock with fan-in: the thing everything else is built
 * on is what a newcomer needs pointed out, and it is often the quietest.
 */
function compareModules(a: ModuleFact, b: ModuleFact): number {
  if (b.importedBy !== a.importedBy) return b.importedBy - a.importedBy;
  if (b.sourceFiles !== a.sourceFiles) return b.sourceFiles - a.sourceFiles;
  if (b.commits !== a.commits) return b.commits - a.commits;
  return a.path.localeCompare(b.path);
}

function isoDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}
