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

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

export interface RepoFileEntry {
  name: string;
  /** Forward-slash path relative to the repository root. */
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'submodule';
}

/** Read access to one revision of a repository, remote or checked out. */
export interface RepoFiles {
  /** Entries directly under `dir`; empty when it does not exist. */
  listDirectory(dir: string): Promise<readonly RepoFileEntry[]>;
  readFile(path: string): Promise<string | null>;
}

function entryType(entry: { isFile(): boolean; isDirectory(): boolean }): RepoFileEntry['type'] {
  if (entry.isFile()) return 'file';
  return entry.isDirectory() ? 'dir' : 'symlink';
}

/** The working tree at `root`, as it is on disk. */
export function localRepoFiles(root: string): RepoFiles {
  return {
    listDirectory(dir) {
      const absolute = join(root, dir);
      if (!existsSync(absolute)) {
        return Promise.resolve([]);
      }
      return Promise.resolve(
        readdirSync(absolute, { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          path: posix.join(dir, entry.name),
          type: entryType(entry),
        })),
      );
    },
    readFile(path) {
      const absolute = join(root, path);
      const isFile = existsSync(absolute) && statSync(absolute).isFile();
      return Promise.resolve(isFile ? readFileSync(absolute, 'utf8') : null);
    },
  };
}
