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

import { isLocalAbsolutePath } from '@/core/io/fs-utils.ts';

export function cursorTurnId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && !/[\0\r\n]/.test(value) ? value : undefined;
}

// Cursor sends URI paths with a leading slash even for Windows drive letters.
export function workspaceRootToPath(workspaceRoot: string): string {
  return workspaceRoot.replace(/^\/(?=[A-Za-z]:)/, '');
}

export function absoluteCursorPath(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (typeof value !== 'string' || /[\0\r\n]/.test(value)) return undefined;
  const candidate = platform === 'win32' ? workspaceRootToPath(value) : value;
  if (candidate.split(platform === 'win32' ? /[\\/]/ : '/').includes('..')) return undefined;
  if (!isLocalAbsolutePath(candidate, platform)) return undefined;
  return platform === 'win32' ? win32.normalize(candidate) : posix.normalize(candidate);
}
