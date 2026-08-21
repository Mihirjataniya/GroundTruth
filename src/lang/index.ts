import { pythonPack } from './python.js';
import { tsJsPack } from './tsjs.js';
import type { LanguagePack } from './types.js';

export { blankComments, blankPythonComments } from './strip.js';
export { tsJsPack, resolveNodeSpecifier, NODE_BUILTINS } from './tsjs.js';
export {
  pythonPack,
  resolvePythonSpecifier,
  isDeclared,
  normaliseDistribution,
  PY_STDLIB,
  PY_IMPORT_TO_DISTRIBUTION,
} from './python.js';
export type { LanguagePack, ResolveContext, Resolution, WorkspaceTarget } from './types.js';

/**
 * Every language the collector understands.
 *
 * Order decides nothing: extensions are claimed exclusively, and two packs
 * claiming the same extension would be a bug in the packs rather than
 * something to resolve by precedence.
 */
export const packs: LanguagePack[] = [tsJsPack, pythonPack];

/** The pack that claims a given file extension, if any. */
export function packForExtension(ext: string): LanguagePack | null {
  const lower = ext.toLowerCase();
  return packs.find((p) => p.extensions.includes(lower)) ?? null;
}
