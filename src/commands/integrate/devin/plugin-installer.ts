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

import type { PluginInstaller, PluginStatus } from '../_common/agent-plugin-types.ts';
import { PLUGIN_REPOSITORY } from '../_common/agent-plugin-types.ts';
function devinStatus(output: string): PluginStatus {
  const text = stripAnsi(output).trim();
  if (text === 'No plugins installed.') return 'missing';
  const [header, ...lines] = text.split(/\r?\n/);
  if (header !== 'Installed plugins') return 'unknown';
  const entries = lines.map((line) => line.trim()).filter(Boolean);
  if (entries.length === 0 || entries.some((line) => !/^•\s+\S+/.test(line))) return 'unknown';
  return entries.some((line) => /^•\s+sonarqube(?:\s|$)/.test(line)) ? 'installed' : 'missing';
}

export const devinPluginInstaller: PluginInstaller = {
  removalArgs: (output) =>
    output.split(/\r?\n/).filter((line) => /^\s*•\s+sonarqube(?:\s|$)/.test(line)).length === 1
      ? ['plugins', 'remove', 'sonarqube', '--local']
      : undefined,
  command: 'devin',
  list: ['plugins', 'list'],
  install: [['plugins', 'install', '--local', '--yes', PLUGIN_REPOSITORY]],
  status: devinStatus,
};
