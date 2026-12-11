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

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { LifecycleState, SonarCommand, SonarOption } from '@/core/commands/sonar-command.ts';

type Stage = LifecycleState['stage'] | 'private-beta';
interface Entry {
  name: string;
  stage: Stage;
  details: string;
  option: boolean;
}

function isPrivate(stage: Stage): boolean {
  return stage === 'alpha' || stage === 'private-beta';
}

function entry(
  name: string,
  lifecycle: LifecycleState,
  parent: Stage,
  details: string[],
  option = false,
): Entry {
  let stage: Stage = lifecycle.stage;
  if (isPrivate(parent)) stage = parent;
  else if (lifecycle.stage === 'beta' && lifecycle.betaFlagKey !== undefined)
    stage = 'private-beta';
  if (lifecycle.stage === 'deprecated' && lifecycle.replacement) {
    details.push(`replacement: ${lifecycle.replacement}`);
  }
  return { name, stage, option, details: details.join('; ') };
}

async function snapshot(checkout: string): Promise<Entry[]> {
  // Load the command implementation belonging to this checkout, including its runtime feature gates.
  const source = (path: string) => pathToFileURL(join(checkout, 'src', path)).href;
  const { createCommandTree }: typeof import('@/commands/command-tree.ts') = await import(
    source('commands/command-tree.ts')
  );
  const { createCliRuntime }: typeof import('@/core/commands/cli-runtime.ts') = await import(
    source('core/commands/cli-runtime.ts')
  );
  const { TerminalConsole }: typeof import('@/core/ui/terminal-console.ts') = await import(
    source('core/ui/terminal-console.ts')
  );
  const terminal = new TerminalConsole();
  const runtime = createCliRuntime({
    console: terminal,
    isAlphaEnabled: true,
    isPrivateBetaEnabled: () => true,
  });
  const root = createCommandTree({ console: terminal, runtime });
  const help = root.createHelp();
  const result: Entry[] = [];

  function visit(parent: SonarCommand, prefix: string, inherited: Stage): void {
    for (const child of help.visibleCommands(parent) as SonarCommand[]) {
      if (child.name() === 'help') continue;
      const name = `${prefix} ${child.name()}`;
      const details = [child.description()];
      if (child.rootHelpMetadata.cloudOnly) details.push('SonarQube Cloud only');
      if (child.rootHelpMetadata.requiresVortex) details.push('requires Sonar Vortex');
      const cmd = entry(name, child.lifecycle, inherited, details);
      result.push(cmd);
      for (const flag of child.options as SonarOption[]) {
        if (!flag.hidden && flag.long !== '--help' && flag.lifecycle) {
          result.push(
            entry(`${name} ${flag.long ?? flag.flags}`, flag.lifecycle, cmd.stage, [], true),
          );
        }
      }
      visit(child, name, cmd.stage);
    }
  }
  visit(root, root.name(), 'stable');
  return result;
}

function atRevision(ref: string): Entry[] | undefined {
  // Use an isolated process so historical module imports resolve against their own tree.
  const read = (checkout: string) =>
    JSON.parse(
      execFileSync(process.execPath, ['--no-env-file', fileURLToPath(import.meta.url), checkout], {
        cwd: checkout,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      }),
    ) as Entry[];
  const git = (...args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let checkout: string | undefined;
  let registered = false;
  try {
    if (
      git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}') ===
      git('rev-parse', 'HEAD')
    )
      return read(process.cwd());
    checkout = mkdtempSync(join(tmpdir(), 'sonar-notes-'));
    git('worktree', 'add', '--quiet', '--detach', checkout, ref);
    registered = true;
    symlinkSync(join(process.cwd(), 'node_modules'), join(checkout, 'node_modules'), 'junction');
    return read(checkout);
  } catch (error) {
    console.error(
      `Could not inspect CLI availability at ${ref}:`,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  } finally {
    if (checkout) {
      try {
        if (registered) git('worktree', 'remove', '--force', checkout);
      } catch (error) {
        console.warn('Could not unregister the temporary release worktree:', error);
      } finally {
        rmSync(checkout, { recursive: true, force: true });
      }
    }
  }
}

// Post-release documentation can recover the public surface if older code needs different dependencies.
function documentedPrevious(upper: string, tag: string): Entry[] | undefined {
  interface DocumentedItem {
    stage?: Stage;
    deprecation?: { replacement: string | null };
  }
  interface DocumentedCommand extends DocumentedItem {
    fullName: string;
    options: (DocumentedItem & { long?: string; flags: string })[];
  }
  try {
    const json = execFileSync('git', ['show', `${upper}:docs/data/commands.json`], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const saved = JSON.parse(json) as { version: string; commands: DocumentedCommand[] };
    if (saved.version !== tag.split('.').slice(0, 3).join('.')) return undefined;
    const row = (name: string, item: DocumentedItem, option: boolean): Entry => ({
      name,
      stage: item.stage ?? 'stable',
      option,
      details: item.deprecation?.replacement ? `replacement: ${item.deprecation.replacement}` : '',
    });
    return saved.commands
      .filter((cmd) => cmd.fullName !== 'sonar')
      .flatMap((cmd) => [
        row(cmd.fullName, cmd, false),
        ...cmd.options.map((opt) => row(`${cmd.fullName} ${opt.long || opt.flags}`, opt, true)),
      ]);
  } catch {
    return undefined;
  }
}

function describe(item: Entry): string {
  return `${item.name} [${item.stage}]${item.details ? ': ' + item.details : ''}`;
}

function publicChanges(before: Entry[], after: Entry[]): string[] {
  const publicMap = (items: Entry[]) =>
    new Map(items.filter((item) => !isPrivate(item.stage)).map((item) => [item.name, item]));
  const previous = publicMap(before);
  const current = publicMap(after);
  const lines: string[] = [];
  for (const [name, item] of current) {
    const old = previous.get(name);
    if (!old) lines.push(`- Added or newly public: ${describe(item)}`);
    else if (old.stage !== item.stage) lines.push(`- Changed from ${old.stage}: ${describe(item)}`);
  }
  for (const [name, item] of previous) {
    if (!current.has(name)) lines.push(`- Removed: ${describe(item)}`);
  }
  return lines;
}

export function collectCommandAvailability(upper: string, previousTag?: string): string {
  const current = atRevision(upper);
  if (!current)
    return 'Current command availability is unavailable. Omit unverified availability claims.';
  const lines: string[] = [];
  if (previousTag) {
    const previous = atRevision(previousTag) ?? documentedPrevious(upper, previousTag);
    lines.push(
      `Public CLI changes since ${previousTag}:`,
      ...(previous
        ? publicChanges(previous, current)
        : ['Previous command availability unavailable; do not infer removals.']),
    );
  }
  lines.push('Current public commands and Beta or deprecated options:');
  for (const item of current) {
    if (!isPrivate(item.stage) && (!item.option || item.stage !== 'stable'))
      lines.push(`- ${describe(item)}`);
  }
  lines.push('Private / Alpha commands and options (omit from all sections):');
  for (const item of current) {
    if (isPrivate(item.stage)) lines.push(`- ${item.name} [${item.stage}]`);
  }
  return lines.join('\n');
}

if (import.meta.main) process.stdout.write(JSON.stringify(await snapshot(process.argv[2])));
