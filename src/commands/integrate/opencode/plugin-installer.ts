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

import { stripAnsi } from '@/core/ui/colors.ts';

import {
  PLUGIN_REPOSITORY,
  type PluginInstaller,
  type PluginStatus,
} from '../_common/agent-plugin-types.ts';
function openCodeStatus(output: string): PluginStatus {
  const text = stripAnsi(output).trim();
  if (text === 'No plugins found') return 'missing';
  const [header, ...lines] = text.split(/\r?\n/);
  if (!/^ID\s+VERSION\s+SOURCE$/.test(header.trim()) || lines.length === 0) return 'unknown';
  const rows = lines.map((line) => line.trim().split(/\s+/));
  if (rows.some(([, , source]) => !source)) return 'unknown';
  return rows.some(([id]) => id === 'sonarqube') ? 'installed' : 'missing';
}

export const openCodePluginInstaller: PluginInstaller = {
  removalArgs: (output) => {
    const matches = output
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/))
      .filter(([id]) => id === 'sonarqube');
    const source = `github:${PLUGIN_REPOSITORY}#master`;
    return matches.length === 1 && matches[0][2] === source
      ? ['plugin', 'remove', source]
      : undefined;
  },
  command: 'opencode',
  list: ['plugin', 'list'],
  install: [['plugin', 'add', `github:${PLUGIN_REPOSITORY}#master`]],
  status: openCodeStatus,
  listFromWorkspace: true,
};
