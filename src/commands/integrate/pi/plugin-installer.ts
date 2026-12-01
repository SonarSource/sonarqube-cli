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
function piStatus(output: string): PluginStatus {
  const text = stripAnsi(output);
  if (text.trim() === 'No packages installed.') return 'missing';
  if (!/^(User|Global|Project|Local) packages:/m.test(text)) return 'unknown';
  const userPackages = text.split(/^(?:Project|Local) packages:/m)[0];
  const prefixes = ['git:github.com/', 'https://github.com/', 'git@github.com:'];
  for (const line of userPackages.split('\n')) {
    if (!line.startsWith('  ') || line.startsWith('    ')) continue;
    const source = line.trim().replace(/ \(filtered\)$/, '');
    const prefix = prefixes.find((candidate) => source.startsWith(candidate));
    if (!prefix) continue;
    const repository = source
      .slice(prefix.length)
      .replace(/@[^\s]+$/, '')
      .replace(/\.git$/, '');
    if (repository === PLUGIN_REPOSITORY) return 'installed';
  }
  return 'missing';
}

export const piPluginInstaller: PluginInstaller = {
  removalArgs: (output) => {
    const section = output.split(/^(?:Project|Local) packages:/m)[0];
    const matches = section
      .split(/\r?\n/)
      .filter((line) => /^ {2}\S/.test(line))
      .map((line) => line.trim().replace(/ \(filtered\)$/, ''))
      .filter((line) =>
        /^(?:git:github\.com\/|https:\/\/github\.com\/|git@github\.com:)SonarSource\/sonarqube-agent-plugins(?:\.git)?(?:@[^\s]+)?$/.test(
          line,
        ),
      );
    return matches.length === 1 ? ['remove', matches[0]] : undefined;
  },
  command: 'pi',
  list: ['list'],
  install: [['install', `git:github.com/${PLUGIN_REPOSITORY}`]],
  status: piStatus,
};
