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

import { execFileSync, type StdioOptions } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ClidocCommand, ClidocOption } from '../docs/generate-docs.ts';
import { describeError } from './describe-error.ts';

interface SurfaceEntry {
  stage: string;
  replacement?: string | null;
  // Owning command for an option entry; undefined for commands.
  command?: string;
}

type PublicSurface = Map<string, SurfaceEntry>;

// Only the fields that the surface diff reads.
type DocsOption = Pick<ClidocOption, 'flags' | 'long' | 'stage' | 'deprecation'>;
type DocsCommand = Pick<ClidocCommand, 'fullName' | 'stage' | 'deprecation'> & {
  options: DocsOption[];
};

const LIST_PRIVATE_SCRIPT = fileURLToPath(new URL('./list-private-commands.ts', import.meta.url));

/** A release extracted from git: its public surface and its Alpha and Private Beta commands. */
interface ReleaseSnapshot {
  surface: PublicSurface;
  privateCommands: string[];
}

const PUBLIC_STAGES = new Set(['stable', 'beta', 'deprecated']);
// stderr is piped so that a failed command's error message says why it failed.
const QUIET: StdioOptions = ['ignore', 'ignore', 'pipe'];

/** Extracts `ref` and reads its public surface (via its own docs generator) and its private commands. */
export function loadReleaseSnapshot(ref: string): ReleaseSnapshot {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-surface-'));
  try {
    const archive = join(dir, 'source.tar');
    execFileSync('git', ['archive', '--format=tar', '-o', archive, ref], { stdio: QUIET });
    execFileSync('tar', ['-xf', 'source.tar'], { cwd: dir, stdio: QUIET });
    execFileSync('bun', ['ci'], { cwd: dir, stdio: QUIET });
    return { surface: readPublicSurface(dir, ref), privateCommands: readPrivateCommands(dir) };
  } catch (err) {
    throw new Error(`Could not read the CLI commands of ${ref}: ${describeError(err)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readPublicSurface(dir: string, ref: string): PublicSurface {
  execFileSync('bun', ['run', 'build-scripts/docs/generate-docs.ts'], { cwd: dir, stdio: QUIET });
  const raw: unknown = JSON.parse(readFileSync(join(dir, 'docs/data/commands.json'), 'utf-8'));
  return toPublicSurface(parseDocsCommands(raw, ref));
}

function readPrivateCommands(dir: string): string[] {
  const script = 'release-notes-list-private-commands.ts';
  copyFileSync(LIST_PRIVATE_SCRIPT, join(dir, script));
  const output = execFileSync('bun', ['run', script], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const entries: unknown = JSON.parse(output);
  if (!Array.isArray(entries) || !entries.every((entry) => typeof entry === 'string')) {
    throw new Error('list-private-commands.ts did not print a JSON array of strings');
  }
  return entries;
}

function parseDocsCommands(raw: unknown, ref: string): DocsCommand[] {
  const fail = (detail: string): never => {
    throw new Error(
      `Unexpected docs/data/commands.json format at ${ref}: ${detail}. Update the surface diff in build-scripts/release-notes/cli-surface.ts to match build-scripts/docs/generate-docs.ts.`,
    );
  };
  const commands = isRecord(raw) ? raw.commands : undefined;
  if (!Array.isArray(commands)) return fail('missing "commands" array');
  for (const [index, command] of commands.entries()) {
    const where = `commands[${index}]`;
    if (!isRecord(command)) return fail(`${where} is not an object`);
    if (typeof command.fullName !== 'string') fail(`${where}.fullName is not a string`);
    checkStage(command.stage, `${where}.stage`, fail);
    checkDeprecation(command.deprecation, `${where}.deprecation`, fail);
    if (!Array.isArray(command.options)) return fail(`${where}.options is not an array`);
    for (const [optionIndex, option] of command.options.entries()) {
      const optionWhere = `${where}.options[${optionIndex}]`;
      if (!isRecord(option)) return fail(`${optionWhere} is not an object`);
      if (typeof option.flags !== 'string' || typeof option.long !== 'string') {
        fail(`${optionWhere}.flags/long are not strings`);
      }
      if (option.stage !== undefined) checkStage(option.stage, `${optionWhere}.stage`, fail);
      checkDeprecation(option.deprecation, `${optionWhere}.deprecation`, fail);
    }
  }
  return commands as DocsCommand[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkStage(stage: unknown, where: string, fail: (detail: string) => never): void {
  if (typeof stage !== 'string' || !PUBLIC_STAGES.has(stage)) {
    fail(`${where} is ${JSON.stringify(stage)}, expected one of ${[...PUBLIC_STAGES].join(', ')}`);
  }
}

function checkDeprecation(
  deprecation: unknown,
  where: string,
  fail: (detail: string) => never,
): void {
  if (deprecation === undefined) return;
  const replacement = isRecord(deprecation) ? deprecation.replacement : undefined;
  if (replacement !== null && typeof replacement !== 'string') {
    fail(`${where}.replacement is neither a string nor null`);
  }
}

function toPublicSurface(commands: DocsCommand[]): PublicSurface {
  const surface: PublicSurface = new Map();
  for (const command of commands) {
    if (command.fullName === 'sonar') continue;
    surface.set(command.fullName, {
      stage: command.stage,
      replacement: command.deprecation?.replacement,
    });
    for (const option of command.options) {
      surface.set(`${command.fullName} ${option.long || option.flags}`, {
        stage: option.stage ?? 'stable',
        replacement: option.deprecation?.replacement,
        command: command.fullName,
      });
    }
  }
  return surface;
}

export interface SurfaceChange {
  line: string;
  // Set for removals and deprecations: the command, or the command and the option.
  mustMention?: string[];
}

/** One line per user-visible change; options of an added or removed command are folded into it. */
export function diffPublicSurface(previous: PublicSurface, next: PublicSurface): SurfaceChange[] {
  const changes: SurfaceChange[] = [];
  for (const [key, entry] of previous) {
    if (!next.has(key) && (entry.command === undefined || next.has(entry.command))) {
      changes.push({ line: `- Removed: \`${key}\``, mustMention: namesOf(key, entry) });
    }
  }
  for (const [key, entry] of next) {
    const before = previous.get(key);
    if (before === undefined) {
      if (entry.command === undefined || previous.has(entry.command)) {
        changes.push({ line: `- Added: \`${key}\`` });
      }
    } else if (before.stage !== entry.stage) {
      changes.push(describeStageChange(key, before, entry));
    }
  }
  return changes;
}

function describeStageChange(
  key: string,
  before: SurfaceEntry,
  after: SurfaceEntry,
): SurfaceChange {
  if (after.stage !== 'deprecated') {
    return { line: `- Stage changed: \`${key}\` ${before.stage} → ${after.stage}` };
  }
  const replacement = after.replacement
    ? `replacement: \`${after.replacement}\``
    : 'no replacement';
  return { line: `- Deprecated: \`${key}\` (${replacement})`, mustMention: namesOf(key, after) };
}

function namesOf(key: string, entry: SurfaceEntry): string[] {
  return entry.command === undefined ? [key] : [entry.command, key.slice(entry.command.length + 1)];
}
