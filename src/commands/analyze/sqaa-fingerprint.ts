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

import { createHash } from 'node:crypto';

import { readSqaaFileContent } from './sqaa-api.ts';
import { type ChangeSetOptions, resolveChangeSet } from './sqaa-changeset.ts';
import { toRelativePosixPath } from './sqaa-paths.ts';

export interface EditedWorktreeFingerprintTarget {
  cwd: string;
  editedFiles: readonly string[];
  branch?: string;
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export async function fingerprintGitChangeSet(
  cwd: string,
  options: ChangeSetOptions = {},
): Promise<string> {
  const { files, repoRoot } = await resolveChangeSet(cwd, options);
  const entries = files
    .map((file): [string, string] => [
      toRelativePosixPath(file, repoRoot),
      readSqaaFileContent(file),
    ])
    .sort(([a], [b]) => compareCodeUnits(a, b));
  return createHash('sha256')
    .update(JSON.stringify(options.base ? [options.base, entries] : entries))
    .digest('hex');
}

export function fingerprintEditedWorktrees(
  targets: readonly EditedWorktreeFingerprintTarget[],
): string {
  const entries = [...targets]
    .sort((a, b) => compareCodeUnits(a.cwd, b.cwd))
    .map(({ cwd, editedFiles, branch }) => [
      cwd,
      branch ?? null,
      [...editedFiles]
        .sort(compareCodeUnits)
        .map((file): [string, string] => [file, readSqaaFileContent(file)]),
    ]);
  return createHash('sha256')
    .update(JSON.stringify(['edited-worktrees', entries]))
    .digest('hex');
}
