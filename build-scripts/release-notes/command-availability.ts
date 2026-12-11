/*
 * SonarQube CLI
 * Copyright (C) SonarSource Sàrl
 * mailto:info AT sonarsource DOT com
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Lesser General Public
 * License as published by the Free Software Foundation; either
 * version 3 of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public License
 * along with this program; if not, write to the Free Software Foundation,
 * Inc., 51 Franklin Street, Fifth Floor, Boston, MA  02110-1301, USA.
 */

/**
 * Inspects the canonical CLI command tree to produce structured availability
 * evidence and public-surface diffs for release-note generation.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createCommandTree } from '@/commands/command-tree.ts';
import { createCliRuntime } from '@/core/commands/cli-runtime.ts';
import type {
  LifecycleState,
  RootHelpMetadata,
  SonarCommand,
  StageName,
} from '@/core/commands/sonar-command.ts';
import { stageHelpTag } from '@/core/commands/sonar-command.ts';
import { TerminalConsole } from '@/core/ui/terminal-console.ts';

export type EffectiveVisibility = 'public' | 'alpha' | 'private-beta';

export interface DeprecationInfo {
  sinceVersion: string;
  replacement: string | null;
}

export interface OptionAvailability {
  flag: string;
  stage: StageName;
  visibility: EffectiveVisibility;
  betaFlagKey?: string;
  deprecation?: DeprecationInfo;
}

export interface CommandAvailability {
  fullName: string;
  description: string;
  stage: StageName;
  visibility: EffectiveVisibility;
  betaFlagKey?: string;
  cloudOnly: boolean;
  requiresVortex: boolean;
  deprecation?: DeprecationInfo;
  options: OptionAvailability[];
}

export interface ParsedCommandsJson {
  version: string;
  commands: CommandAvailability[];
}

/** Structural subset of SonarOption so snapshotting also works across git-worktree realms. */
export interface OptionNodeLike {
  readonly flags: string;
  readonly long?: string;
  readonly hidden?: boolean;
  readonly lifecycle?: LifecycleState;
}

/** Structural subset of SonarCommand so snapshotting also works across git-worktree realms. */
export interface CommandNodeLike {
  name(): string;
  description(): string;
  readonly lifecycle: LifecycleState;
  readonly rootHelpMetadata?: RootHelpMetadata;
  readonly options: readonly OptionNodeLike[];
  createHelp(): { visibleCommands(cmd: unknown): unknown[] };
}

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function visibilityForLifecycle(
  lifecycle: LifecycleState,
  inherited: EffectiveVisibility,
): EffectiveVisibility {
  if (inherited !== 'public') {
    return inherited;
  }
  switch (lifecycle.stage) {
    case 'alpha':
      return 'alpha';
    case 'beta':
      return lifecycle.betaFlagKey !== undefined ? 'private-beta' : 'public';
    case 'stable':
    case 'deprecated':
      return 'public';
    default: {
      const _exhaustive: never = lifecycle;
      return _exhaustive;
    }
  }
}

function deprecationFromLifecycle(lifecycle: LifecycleState): DeprecationInfo | undefined {
  if (lifecycle.stage !== 'deprecated') {
    return undefined;
  }
  return {
    sinceVersion: lifecycle.sinceVersion,
    replacement: lifecycle.replacement,
  };
}

function stripLifecycleTag(description: string, stage: StageName): string {
  const tag = stageHelpTag(stage);
  const suffix = tag ? ` ${tag}` : '';
  return suffix && description.endsWith(suffix)
    ? description.slice(0, -suffix.length)
    : description;
}

function serializeCommandOptions(
  cmd: CommandNodeLike,
  parentVisibility: EffectiveVisibility,
): OptionAvailability[] {
  const result: OptionAvailability[] = [];
  for (const option of cmd.options) {
    if (option.hidden || option.long === '--help' || !option.lifecycle) {
      continue;
    }
    const lifecycle = option.lifecycle;
    const visibility = visibilityForLifecycle(lifecycle, parentVisibility);
    const deprecation = deprecationFromLifecycle(lifecycle);
    result.push({
      flag: option.long ?? option.flags,
      stage: lifecycle.stage,
      visibility,
      ...(lifecycle.stage === 'beta' && lifecycle.betaFlagKey !== undefined
        ? { betaFlagKey: lifecycle.betaFlagKey }
        : {}),
      ...(deprecation ? { deprecation } : {}),
    });
  }
  return result;
}

/** Walk a command tree (with all stages visible) and return flat availability entries. */
export function snapshotCommandTree(root: CommandNodeLike): CommandAvailability[] {
  const entries: CommandAvailability[] = [];
  const help = root.createHelp();

  function visit(
    cmd: CommandNodeLike,
    prefix: string,
    inheritedVisibility: EffectiveVisibility,
  ): void {
    const fullName = `${prefix} ${cmd.name()}`.trim();
    const visibility = visibilityForLifecycle(cmd.lifecycle, inheritedVisibility);
    const deprecation = deprecationFromLifecycle(cmd.lifecycle);
    const meta = cmd.rootHelpMetadata ?? {};

    entries.push({
      fullName,
      description: stripLifecycleTag(cmd.description() ?? '', cmd.lifecycle.stage),
      stage: cmd.lifecycle.stage,
      visibility,
      ...(cmd.lifecycle.stage === 'beta' && cmd.lifecycle.betaFlagKey !== undefined
        ? { betaFlagKey: cmd.lifecycle.betaFlagKey }
        : {}),
      cloudOnly: Boolean(meta.cloudOnly),
      requiresVortex: Boolean(meta.requiresVortex),
      ...(deprecation ? { deprecation } : {}),
      options: serializeCommandOptions(cmd, visibility),
    });

    const visibleChildren = (help.visibleCommands(cmd) as CommandNodeLike[]).filter(
      (child) => child.name() !== 'help',
    );
    for (const child of visibleChildren) {
      visit(child, fullName, visibility);
    }
  }

  const topLevel = (help.visibleCommands(root) as CommandNodeLike[]).filter(
    (child) => child.name() !== 'help',
  );
  for (const child of topLevel) {
    visit(child, root.name(), 'public');
  }
  return entries;
}

/** Build the current checkout's command tree with Alpha and Private Beta registered for inspection. */
export function snapshotCurrentCommandTree(): CommandAvailability[] {
  const console = new TerminalConsole();
  const runtime = createCliRuntime({
    console,
    isAlphaEnabled: true,
    isPrivateBetaEnabled: () => true,
  });
  const root: SonarCommand = createCommandTree({ console, runtime });
  return snapshotCommandTree(root);
}

interface RawCommandsJsonOption {
  flags?: unknown;
  long?: unknown;
  stage?: unknown;
  deprecation?: { sinceVersion?: unknown; replacement?: unknown };
}

interface RawCommandsJsonEntry {
  fullName?: unknown;
  description?: unknown;
  isRoot?: unknown;
  stage?: unknown;
  deprecation?: { sinceVersion?: unknown; replacement?: unknown };
  options?: unknown;
}

function asStageName(value: unknown): StageName {
  if (value === 'stable' || value === 'beta' || value === 'deprecated' || value === 'alpha') {
    return value;
  }
  return 'stable';
}

function asDeprecation(raw: unknown): DeprecationInfo | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const obj = raw as { sinceVersion?: unknown; replacement?: unknown };
  if (typeof obj.sinceVersion !== 'string') {
    return undefined;
  }
  return {
    sinceVersion: obj.sinceVersion,
    replacement: typeof obj.replacement === 'string' ? obj.replacement : null,
  };
}

/** Parse a `docs/data/commands.json` snapshot representing a previous release's public surface. */
export function parseCommandsJsonSnapshot(rawJson: string): ParsedCommandsJson | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') {
    return null;
  }
  const root = parsed as { version?: unknown; commands?: unknown };
  if (typeof root.version !== 'string' || !Array.isArray(root.commands)) {
    return null;
  }

  const commands: CommandAvailability[] = [];
  for (const item of root.commands as RawCommandsJsonEntry[]) {
    if (item.isRoot === true || typeof item.fullName !== 'string') {
      continue;
    }
    const rawOptions = Array.isArray(item.options) ? (item.options as RawCommandsJsonOption[]) : [];
    const options: OptionAvailability[] = [];
    for (const opt of rawOptions) {
      const flag =
        typeof opt.long === 'string' && opt.long
          ? opt.long
          : typeof opt.flags === 'string'
            ? opt.flags
            : '';
      if (!flag) {
        continue;
      }
      const deprecation = asDeprecation(opt.deprecation);
      options.push({
        flag,
        stage: asStageName(opt.stage),
        visibility: 'public',
        ...(deprecation ? { deprecation } : {}),
      });
    }
    const deprecation = asDeprecation(item.deprecation);
    commands.push({
      fullName: item.fullName,
      description: typeof item.description === 'string' ? item.description : '',
      stage: asStageName(item.stage),
      visibility: 'public',
      cloudOnly: false,
      requiresVortex: false,
      ...(deprecation ? { deprecation } : {}),
      options,
    });
  }
  return { version: root.version, commands };
}

function formatQualifiers(cmd: CommandAvailability): string {
  const tags: string[] = [cmd.stage];
  if (cmd.cloudOnly) {
    tags.push('SonarQube Cloud only');
  }
  if (cmd.requiresVortex) {
    tags.push('requires Sonar Vortex');
  }
  if (cmd.deprecation) {
    const repl = cmd.deprecation.replacement
      ? `replacement: ${cmd.deprecation.replacement}`
      : 'no replacement';
    tags.push(`since ${cmd.deprecation.sinceVersion}, ${repl}`);
  }
  return tags.join(', ');
}

function formatDeprecationSuffix(deprecation: DeprecationInfo | undefined): string {
  if (!deprecation) {
    return '';
  }
  return deprecation.replacement
    ? ` (deprecated since ${deprecation.sinceVersion}; replacement: ${deprecation.replacement})`
    : ` (deprecated since ${deprecation.sinceVersion})`;
}

function formatDiffSection(
  current: CommandAvailability[],
  previous: CommandAvailability[],
  previousLabel: string,
): string[] {
  const prevPublic = new Map(
    previous.filter((c) => c.visibility === 'public').map((c) => [c.fullName, c]),
  );
  const currPublic = new Map(
    current.filter((c) => c.visibility === 'public').map((c) => [c.fullName, c]),
  );

  const addedCommands: string[] = [];
  const stageChanges: string[] = [];
  const removedCommands: string[] = [];
  const optionChanges: string[] = [];

  for (const [name, curr] of currPublic) {
    const prev = prevPublic.get(name);
    if (!prev) {
      const desc = curr.description ? ` — ${curr.description}` : '';
      addedCommands.push(`- ${name} [${formatQualifiers(curr)}]${desc}`);
      continue;
    }

    if (prev.stage !== curr.stage) {
      stageChanges.push(`- ${name}: ${prev.stage} -> ${formatQualifiers(curr)}`);
    }

    const prevOpts = new Map(
      prev.options.filter((o) => o.visibility === 'public').map((o) => [o.flag, o]),
    );
    const currOpts = new Map(
      curr.options.filter((o) => o.visibility === 'public').map((o) => [o.flag, o]),
    );

    for (const [flag, opt] of currOpts) {
      const prevOpt = prevOpts.get(flag);
      if (!prevOpt) {
        optionChanges.push(`- ${name}: added ${flag} [${opt.stage}]`);
      } else if (prevOpt.stage !== opt.stage) {
        optionChanges.push(
          `- ${name}: ${flag} changed ${prevOpt.stage} -> ${opt.stage}${formatDeprecationSuffix(opt.deprecation)}`,
        );
      }
    }
    for (const [flag, prevOpt] of prevOpts) {
      if (!currOpts.has(flag)) {
        optionChanges.push(
          `- ${name}: removed ${flag}${formatDeprecationSuffix(prevOpt.deprecation)}`,
        );
      }
    }
  }

  for (const [name, prev] of prevPublic) {
    if (!currPublic.has(name)) {
      removedCommands.push(`- ${name}${formatDeprecationSuffix(prev.deprecation)}`);
    }
  }

  const lines: string[] = [`Public CLI changes since ${previousLabel}:`];
  if (
    addedCommands.length === 0 &&
    stageChanges.length === 0 &&
    removedCommands.length === 0 &&
    optionChanges.length === 0
  ) {
    lines.push('- No public command or option surface changes detected.');
    return lines;
  }

  if (addedCommands.length > 0) {
    lines.push('Added or newly public commands:', ...addedCommands);
  }
  if (stageChanges.length > 0) {
    lines.push('Command stage changes:', ...stageChanges);
  }
  if (removedCommands.length > 0) {
    lines.push('Removed public commands:', ...removedCommands);
  }
  if (optionChanges.length > 0) {
    lines.push('Public option changes:', ...optionChanges);
  }
  return lines;
}

/** Render structured availability evidence (public diff, current public surface, and private omit list). */
export function formatAvailabilityEvidence(
  current: CommandAvailability[],
  previous: CommandAvailability[] | null,
  previousLabel?: string,
): string {
  const sections: string[] = [];

  if (previous && previousLabel) {
    sections.push(formatDiffSection(current, previous, previousLabel).join('\n'));
  }

  const publicLines: string[] = ['Current public commands:'];
  const privateLines: string[] = ['Private / Alpha commands and options (omit from all sections):'];

  for (const cmd of current) {
    if (cmd.visibility !== 'public') {
      const reason =
        cmd.visibility === 'private-beta' && cmd.betaFlagKey
          ? `private beta (${cmd.betaFlagKey})`
          : cmd.visibility;
      privateLines.push(`- ${cmd.fullName} [${reason}]`);
      continue;
    }

    const deprecatedOptions = cmd.options
      .filter((o) => o.visibility === 'public' && o.stage === 'deprecated')
      .map((o) => `${o.flag}${formatDeprecationSuffix(o.deprecation)}`);
    const betaOptions = cmd.options
      .filter((o) => o.visibility === 'public' && o.stage === 'beta')
      .map((o) => o.flag);
    const notes: string[] = [];
    if (betaOptions.length > 0) {
      notes.push(`beta options: ${betaOptions.join(', ')}`);
    }
    if (deprecatedOptions.length > 0) {
      notes.push(`deprecated options: ${deprecatedOptions.join('; ')}`);
    }
    const notesSuffix = notes.length > 0 ? ` (${notes.join('; ')})` : '';
    const descSuffix = cmd.description ? `: ${cmd.description}` : '';
    publicLines.push(`- ${cmd.fullName} [${formatQualifiers(cmd)}]${descSuffix}${notesSuffix}`);

    for (const opt of cmd.options) {
      if (opt.visibility !== 'public') {
        const reason =
          opt.visibility === 'private-beta' && opt.betaFlagKey
            ? `private beta (${opt.betaFlagKey})`
            : opt.visibility;
        privateLines.push(`- ${cmd.fullName} ${opt.flag} [${reason}]`);
      }
    }
  }

  sections.push(publicLines.join('\n'));
  if (privateLines.length > 1) {
    sections.push(privateLines.join('\n'));
  }

  return sections.join('\n\n');
}

function tryGit(args: string[]): string {
  try {
    return execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function isSameCommit(refA: string, refB: string): boolean {
  const shaA = tryGit(['rev-parse', '--verify', '--quiet', '--end-of-options', `${refA}^{commit}`]);
  const shaB = tryGit(['rev-parse', '--verify', '--quiet', '--end-of-options', `${refB}^{commit}`]);
  return shaA !== '' && shaA === shaB;
}

function shortVersion(tag: string): string {
  const parts = tag.split('.');
  return parts.length < 3 ? tag : parts.slice(0, 3).join('.');
}

function snapshotCommandTreeAtRef(ref: string): CommandAvailability[] | null {
  if (isSameCommit(ref, 'HEAD')) {
    return snapshotCurrentCommandTree();
  }

  const worktreeDir = mkdtempSync(join(tmpdir(), 'sonar-relnotes-tree-'));
  let worktreeAdded = false;
  try {
    execFileSync('git', ['worktree', 'add', '--detach', '--quiet', worktreeDir, ref], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    worktreeAdded = true;

    const repoNodeModules = join(REPO_ROOT, 'node_modules');
    const worktreeNodeModules = join(worktreeDir, 'node_modules');
    if (existsSync(repoNodeModules) && !existsSync(worktreeNodeModules)) {
      symlinkSync(
        repoNodeModules,
        worktreeNodeModules,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    }

    const helperUrl = pathToFileURL(fileURLToPath(import.meta.url)).href;
    const script = [
      "import { createCommandTree } from './src/commands/command-tree.ts';",
      "import { createCliRuntime } from './src/core/commands/cli-runtime.ts';",
      "import { TerminalConsole } from './src/core/ui/terminal-console.ts';",
      `import { snapshotCommandTree } from ${JSON.stringify(helperUrl)};`,
      'const console = new TerminalConsole();',
      'const runtime = createCliRuntime({ console, isAlphaEnabled: true, isPrivateBetaEnabled: () => true });',
      'process.stdout.write(JSON.stringify(snapshotCommandTree(createCommandTree({ console, runtime }))));',
    ].join('\n');

    const stdout = execFileSync(process.execPath, ['-e', script], {
      cwd: worktreeDir,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return JSON.parse(stdout) as CommandAvailability[];
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Warning: could not inspect command tree at ${ref}: ${message}`);
    return null;
  } finally {
    if (worktreeAdded) {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', worktreeDir], {
          cwd: REPO_ROOT,
          stdio: ['ignore', 'ignore', 'ignore'],
        });
      } catch {
        // Best-effort cleanup; directory removal below handles remaining files.
      }
    }
    rmSync(worktreeDir, { recursive: true, force: true });
  }
}

function loadPreviousSnapshot(upper: string, previousTag: string): CommandAvailability[] | null {
  // Fast path: post-release automation commits the previous release's public command surface.
  const commandsJson = tryGit(['show', `${upper}:docs/data/commands.json`]);
  if (commandsJson) {
    const parsed = parseCommandsJsonSnapshot(commandsJson);
    if (parsed && parsed.version === shortVersion(previousTag)) {
      return parsed.commands;
    }
  }
  return snapshotCommandTreeAtRef(previousTag);
}

/** Collect structured command availability for `upper` and diff it against `previousTag`. */
export function collectCommandAvailability(upper: string, previousTag?: string): string {
  const current = snapshotCommandTreeAtRef(upper);
  if (!current) {
    return '(Command availability snapshot unavailable for this revision.)';
  }
  const previous = previousTag ? loadPreviousSnapshot(upper, previousTag) : null;
  return formatAvailabilityEvidence(current, previous, previousTag);
}
