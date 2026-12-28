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

import { posix, win32 } from 'node:path';

const WIN32_ABSOLUTE_ROOT_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;

// Cursor sends URI paths with a leading slash even for Windows drive letters.
export function workspaceRootToPath(workspaceRoot: string): string {
  return workspaceRoot.replace(/^\/(?=[A-Za-z]:)/, '');
}

export function absoluteCursorPath(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (typeof value !== 'string' || /[\0\r\n]/.test(value)) return undefined;
  const candidate = workspaceRootToPath(value);
  if (candidate.split(/[\\/]/).includes('..')) return undefined;
  if (platform === 'win32') {
    return WIN32_ABSOLUTE_ROOT_RE.test(candidate) ? win32.normalize(candidate) : undefined;
  }
  return posix.isAbsolute(candidate) ? posix.normalize(candidate) : undefined;
}
