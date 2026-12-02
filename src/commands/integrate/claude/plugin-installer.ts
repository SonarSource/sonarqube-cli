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

import {
  AGENT_PLUGIN_NAME,
  AGENT_PLUGINS_MARKETPLACE_NAME,
} from '@/core/host/install/agent-plugins.ts';

import {
  jsonPluginStatus,
  ownedEntryVersion,
  type PluginInstaller,
} from '../_common/agent-plugin-types.ts';
import { singlePluginEntry } from '../_common/agent-plugin-types.ts';

const OWNED_PLUGIN_ID = `${AGENT_PLUGIN_NAME}@${AGENT_PLUGINS_MARKETPLACE_NAME}`;

export const claudePluginInstaller: PluginInstaller = {
  removalArgs: (output) => {
    const entry = singlePluginEntry(output, 'id');
    if (
      entry?.scope !== 'user' ||
      typeof entry.id !== 'string' ||
      !/^sonarqube@[a-zA-Z0-9._-]+$/.test(entry.id)
    )
      return undefined;
    return ['plugin', 'uninstall', entry.id, '--scope', 'user'];
  },
  command: 'claude',
  list: ['plugin', 'list', '--json'],
  install: [['plugin', 'install', 'sonarqube@claude-plugins-official', '--scope', 'user']],
  status: (output) => jsonPluginStatus(output, 'id', true),
  bundle: {
    ownedVersion: (output) => ownedEntryVersion(output, 'id', OWNED_PLUGIN_ID),
    // Re-adding an already registered marketplace succeeds, so registration needs no check.
    install: (bundle) =>
      Promise.resolve([
        ['plugin', 'marketplace', 'add', bundle.marketplaceRoot],
        ['plugin', 'install', OWNED_PLUGIN_ID, '--scope', 'user'],
      ]),
    // Claude caches plugins per version; it re-reads the local marketplace before updating.
    refresh: () => [
      ['plugin', 'marketplace', 'update', AGENT_PLUGINS_MARKETPLACE_NAME],
      ['plugin', 'update', OWNED_PLUGIN_ID, '--scope', 'user'],
    ],
    cleanupAfterRemoval: (output) =>
      ownedEntryVersion(output, 'id', OWNED_PLUGIN_ID) === undefined
        ? []
        : [['plugin', 'marketplace', 'remove', AGENT_PLUGINS_MARKETPLACE_NAME]],
  },
};
