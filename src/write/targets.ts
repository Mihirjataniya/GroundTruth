import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * A file that receives the generated block.
 *
 * `header` is written only when the file does not exist yet. Some agents
 * decide whether to load a rules file from its frontmatter, so a file created
 * from nothing but a generated block would be ignored by the very tool it was
 * written for. It is data attached to a preset, never a branch in the writer —
 * the block itself is the same bytes for every target.
 */
export interface TargetSpec {
  path: string;
  header?: string;
}

export const DEFAULT_TARGETS = ['CLAUDE.md', 'AGENTS.md'];

export const CONFIG_FILE = '.groundtruth.json';

export class UnknownPresetError extends Error {
  constructor(public readonly preset: string, known: string[]) {
    super(`Unknown preset "${preset}". Known presets: ${known.join(', ')}.`);
    this.name = 'UnknownPresetError';
  }
}

/**
 * Where each agent looks for repository-level instructions.
 *
 * A map, not a set of code paths. Supporting another tool means adding a line
 * here; nothing downstream knows which tool it is writing for.
 */
export const PRESETS: Record<string, TargetSpec[]> = {
  claude: [{ path: 'CLAUDE.md' }],
  // AGENTS.md is a cross-tool convention rather than any one product's file.
  agents: [{ path: 'AGENTS.md' }],
  codex: [{ path: 'AGENTS.md' }],
  cursor: [
    {
      path: '.cursor/rules/groundtruth.mdc',
      header: ['---', 'description: Repository facts derived by groundtruth', 'alwaysApply: true', '---'].join('\n'),
    },
  ],
  copilot: [{ path: '.github/copilot-instructions.md' }],
  windsurf: [
    {
      path: '.windsurf/rules/groundtruth.md',
      header: ['---', 'trigger: always_on', '---'].join('\n'),
    },
  ],
};

export const PRESET_NAMES = Object.keys(PRESETS).sort();

export interface ConfigFile {
  targets?: string[];
  presets?: string[];
}

/** Read `.groundtruth.json` if present, so targets survive between runs. */
export function readConfig(root: string): ConfigFile {
  const configPath = path.join(root, CONFIG_FILE);
  if (!existsSync(configPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const config: ConfigFile = {};
    const targets = stringList(parsed.targets);
    const presets = stringList(parsed.presets);
    if (targets.length) config.targets = targets;
    if (presets.length) config.presets = presets;
    return config;
  } catch {
    return {};
  }
}

/** Expand preset names into the files they stand for. Unknown names are refused, not skipped. */
export function expandPresets(names: string[]): TargetSpec[] {
  const out: TargetSpec[] = [];
  for (const name of names) {
    const key = name.trim().toLowerCase();
    if (!key) continue;
    const preset = PRESETS[key];
    if (!preset) throw new UnknownPresetError(name.trim(), PRESET_NAMES);
    out.push(...preset);
  }
  return out;
}

export interface ResolveTargetsOptions {
  root: string;
  /** `--targets`, already split or still comma-joined. */
  explicit?: string | string[] | undefined;
  /** `--preset`, same. */
  preset?: string | string[] | undefined;
}

/**
 * Decide which files receive the block.
 *
 * Precedence runs from most explicit to least: a flag on this invocation, then
 * a preset on this invocation, then whatever `.groundtruth.json` recorded, then
 * the defaults.
 *
 * The config file is the reason this exists as its own function. It was
 * previously consulted only when the caller passed no targets at all, and the
 * CLI always passed some because the flag carried a default — so a project that
 * wrote `.groundtruth.json` saw it silently ignored, and the documented way to
 * point groundtruth at Cursor or Copilot did nothing.
 */
export function resolveTargets(opts: ResolveTargetsOptions): TargetSpec[] {
  const explicit = splitList(opts.explicit);
  if (explicit.length) return dedupe(explicit.map((path) => ({ path })));

  const presets = splitList(opts.preset);
  if (presets.length) return dedupe(expandPresets(presets));

  const config = readConfig(opts.root);
  const fromConfig = [
    ...(config.presets ? expandPresets(config.presets) : []),
    ...(config.targets ?? []).map((path) => ({ path })),
  ];
  if (fromConfig.length) return dedupe(fromConfig);

  return DEFAULT_TARGETS.map((path) => ({ path }));
}

/** Paths only, for the callers that just need the file list. */
export function targetPaths(targets: TargetSpec[]): string[] {
  return targets.map((t) => t.path);
}

/** First spec wins, so an explicit header is not lost to a later bare mention of the same file. */
function dedupe(targets: TargetSpec[]): TargetSpec[] {
  const seen = new Map<string, TargetSpec>();
  for (const target of targets) if (!seen.has(target.path)) seen.set(target.path, target);
  return [...seen.values()];
}

function splitList(value: string | string[] | undefined): string[] {
  if (value === undefined || value === null) return [];
  const parts = Array.isArray(value) ? value : String(value).split(',');
  return parts.map((p) => p.trim()).filter(Boolean);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}
