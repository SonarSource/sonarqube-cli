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

import { compareCodeUnits } from '@/core/io/strings.ts';

import { readSqaaFileContent } from './sqaa-api.ts';
import { type ChangeSetOptions, resolveChangeSet } from './sqaa-changeset.ts';
import { toRelativePosixPath } from './sqaa-paths.ts';
import type { EditedWorktree } from './sqaa-types.ts';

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

export function fingerprintEditedWorktrees(targets: readonly EditedWorktree[]): string {
  const hash = createHash('sha256').update('edited-worktrees');
  for (const { cwd, branch, editedFiles } of [...targets].sort((a, b) =>
    compareCodeUnits(a.cwd, b.cwd),
  )) {
    hash.update(JSON.stringify([cwd, branch, editedFiles.length]));
    for (const file of [...editedFiles].sort(compareCodeUnits)) {
      hash.update(JSON.stringify([file, readSqaaFileContent(file)]));
    }
  }
  return hash.digest('hex');
}
