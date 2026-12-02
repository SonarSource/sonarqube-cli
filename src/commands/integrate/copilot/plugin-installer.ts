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

import { AGENT_PLUGINS_MARKETPLACE_NAME } from '@/core/host/install/agent-plugins.ts';

import {
  CHECK_TIMEOUT_MS,
  jsonPluginStatus,
  ownedEntryVersion,
  PLUGIN_REPOSITORY,
  type PluginInstaller,
  type RunAgentCommand,
} from '../_common/agent-plugin-types.ts';
import { singlePluginEntry } from '../_common/agent-plugin-types.ts';

/** Copilot lists the CLI's copy under the marketplace it was installed from. */
function ownedVersion(output: string): string | undefined {
  return ownedEntryVersion(output, 'marketplace', AGENT_PLUGINS_MARKETPLACE_NAME);
}

/** Copilot refuses to register a marketplace twice, so check the registered names first. */
async function marketplaceRegistered(run: RunAgentCommand): Promise<boolean> {
  const result = await run(['plugin', 'marketplace', 'list', '--json'], CHECK_TIMEOUT_MS);
  if (result.exitCode !== 0) return false;
  const parsed: unknown = JSON.parse(result.stdout);
  return (
    Array.isArray(parsed) &&
    parsed.some(
      (entry: unknown) =>
        entry &&
        typeof entry === 'object' &&
        'name' in entry &&
        entry.name === AGENT_PLUGINS_MARKETPLACE_NAME,
    )
  );
}

export const copilotPluginInstaller: PluginInstaller = {
  removalArgs: (output) => {
    const entry = singlePluginEntry(output, 'name');
    // "live" plugins load from a local marketplace folder; only the CLI's own folder is removable.
    const removable =
      entry?.source === 'installed' ||
      (entry?.source === 'live' && entry.marketplace === AGENT_PLUGINS_MARKETPLACE_NAME);
    if (!removable || typeof entry.marketplace !== 'string') return undefined;
    const selector = entry.marketplace ? `sonarqube@${entry.marketplace}` : 'sonarqube';
    return /^sonarqube(?:@[a-zA-Z0-9._-]+)?$/.test(selector)
      ? ['plugin', 'uninstall', selector]
      : undefined;
  },
  command: 'copilot',
  list: ['plugin', 'list', '--json'],
  install: [['plugin', 'install', PLUGIN_REPOSITORY]],
  status: (output) => jsonPluginStatus(output, 'name'),
  bundle: {
    ownedVersion,
    install: async (bundle, run) => [
      ...((await marketplaceRegistered(run))
        ? []
        : [['plugin', 'marketplace', 'add', bundle.marketplaceRoot]]),
      ['plugin', 'install', `sonarqube@${AGENT_PLUGINS_MARKETPLACE_NAME}`],
    ],
    // Copilot reads the staged folder in place, so a newer bundle needs no command.
    refresh: () => [],
    // Uninstalling a live plugin only disables it; removing its marketplace unloads it.
    cleanupAfterRemoval: (output) =>
      ownedVersion(output) === undefined
        ? []
        : [['plugin', 'marketplace', 'remove', AGENT_PLUGINS_MARKETPLACE_NAME]],
  },
};
