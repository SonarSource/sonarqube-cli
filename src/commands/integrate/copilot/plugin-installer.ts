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

import { jsonPluginStatus, type PluginInstaller } from '../_common/agent-plugin-types.ts';
import { singlePluginEntry } from '../_common/agent-plugin-types.ts';

export const copilotPluginInstaller: PluginInstaller = {
  removalArgs: (output) => {
    const entry = singlePluginEntry(output, 'name');
    if (entry?.source !== 'installed' || typeof entry.marketplace !== 'string') return undefined;
    const selector = entry.marketplace ? `sonarqube@${entry.marketplace}` : 'sonarqube';
    return /^sonarqube(?:@[a-zA-Z0-9._-]+)?$/.test(selector)
      ? ['plugin', 'uninstall', selector]
      : undefined;
  },
  command: 'copilot',
  list: ['plugin', 'list', '--json'],
  // awesome-copilot is Copilot's default marketplace; direct repository installs are deprecated.
  install: [['plugin', 'install', 'sonarqube@awesome-copilot']],
  status: (output) => jsonPluginStatus(output, 'name'),
};
