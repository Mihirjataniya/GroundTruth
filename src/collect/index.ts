import { COLLECT_SCHEMA_VERSION, type CollectOptions, type CollectResult } from '../types.js';
import { collectWorkflows } from './ci.js';
import { collectFiles } from './files.js';
import { collectHistory } from './history.js';
import { collectImports } from './imports.js';
import { collectPackages } from './manifests.js';
import { collectPythonManifests } from './pymanifests.js';
import { collectUntrackedDocs } from './untracked.js';
import { collectRepoMeta } from './repo.js';

export { collectWorkflows, parseWorkflow } from './ci.js';
export { collectFiles } from './files.js';
export { collectImports, resolveSpecifier } from './imports.js';
export { collectAliasConfigs, aliasConfigFor, parseJsonc } from './tsconfig.js';
export {
  collectHistory,
  parseGitLog,
  DEFAULT_MAX_COMMITS,
  DEFAULT_MAX_FILE_CHANGES,
} from './history.js';
export { collectPackages, parsePackageManifest } from './manifests.js';
export {
  collectPythonManifests,
  parsePyproject,
  parseRequirements,
  requirementName,
} from './pymanifests.js';
export { collectUntrackedDocs } from './untracked.js';
export { collectRepoMeta } from './repo.js';

/**
 * Stage 1: derive raw facts from a repository.
 *
 * No model runs here and none ever will. Everything returned is something git,
 * the filesystem or a manifest reported. What could not be determined is in
 * `gaps`.
 */
export async function collect(dir: string, opts: CollectOptions = {}): Promise<CollectResult> {
  const { meta, gaps: repoGaps } = await collectRepoMeta(dir, opts.ignoreDirtyPaths ?? []);

  // History does not depend on the file list, so it runs alongside it.
  const [{ files, gaps: fileGaps }, history, untracked] = await Promise.all([
    collectFiles(meta.root),
    collectHistory(meta.root, opts),
    collectUntrackedDocs(meta.root),
  ]);

  // Manifests and CI are found by filtering the tracked file list rather than
  // walking the filesystem, so they inherit .gitignore compliance for free.
  const trackedPaths = files.map((f) => f.path);
  const [packages, pythonPackages, workflows] = await Promise.all([
    collectPackages(meta.root, trackedPaths),
    collectPythonManifests(meta.root, trackedPaths),
    collectWorkflows(meta.root, trackedPaths),
  ]);

  // Imports run last: resolution needs the manifests, for workspace names and
  // for the declared-dependency list that keeps a baseUrl probe from claiming
  // an external package as an internal file.
  const imports = await collectImports(
    meta.root,
    files,
    packages.packages,
    pythonPackages.manifests,
  );

  return {
    schemaVersion: COLLECT_SCHEMA_VERSION,
    collectedAt: new Date().toISOString(),
    repo: meta,
    files,
    untrackedDocs: untracked.docs,
    tooling: {
      packages: packages.packages,
      pythonPackages: pythonPackages.manifests,
      workflows: workflows.workflows,
      unparsed: [...packages.unparsed, ...workflows.unparsed].sort(),
    },
    imports: imports.imports,
    commits: history.commits,
    renames: history.renames,
    gaps: [
      ...repoGaps,
      ...fileGaps,
      ...history.gaps,
      ...packages.gaps,
      ...pythonPackages.gaps,
      ...workflows.gaps,
      ...imports.gaps,
      ...untracked.gaps,
    ],
  };
}
