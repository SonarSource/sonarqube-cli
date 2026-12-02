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
import type { SpawnResult } from '@/core/process/process.ts';

import {
  CHECK_TIMEOUT_MS,
  jsonPluginStatus,
  ownedEntryVersion,
  PLUGIN_REPOSITORY,
  type PluginInstaller,
  type PluginStatus,
  type RunAgentCommand,
} from '../_common/agent-plugin-types.ts';
import { singlePluginEntry } from '../_common/agent-plugin-types.ts';

// Codex can wait up to 60 seconds for its remote installed-plugin catalog.
const CODEX_REMOTE_CHECK_TIMEOUT_MS = 75_000;
const OWNED_PLUGIN_ID = `${AGENT_PLUGIN_NAME}@${AGENT_PLUGINS_MARKETPLACE_NAME}`;
// The CLI's own marketplace is checked first; listing an unregistered one returns no plugins.
const LOCAL_MARKETPLACES = [AGENT_PLUGINS_MARKETPLACE_NAME, 'sonar'];
function codexStatus(output: string): PluginStatus {
  const parsed: unknown = JSON.parse(output);
  if (!parsed || typeof parsed !== 'object' || !('installed' in parsed)) return 'unknown';
  return jsonPluginStatus(JSON.stringify(parsed.installed), 'pluginId');
}
async function listAgentPlugins(
  installer: PluginInstaller,
  run: RunAgentCommand,
): Promise<SpawnResult> {
  for (const marketplace of LOCAL_MARKETPLACES) {
    const local = await run([...installer.list, '--marketplace', marketplace], CHECK_TIMEOUT_MS);
    if (local.exitCode === 0 && installedPluginListed(installer, local.stdout)) return local;
  }
  const listed = await run(
    [...installer.list, '--marketplace', 'openai-curated-remote'],
    CODEX_REMOTE_CHECK_TIMEOUT_MS,
  );
  if (
    listed.stderr.includes('failed to list remote marketplace plugins') &&
    !installedPluginListed(installer, listed.stdout)
  ) {
    return { ...listed, exitCode: 1 };
  }
  return listed;
}

async function listPluginsForRemoval(
  installer: PluginInstaller,
  run: RunAgentCommand,
  interactive: boolean,
): Promise<SpawnResult> {
  const installed: unknown[] = [];
  for (const marketplace of [...LOCAL_MARKETPLACES, 'openai-curated-remote']) {
    const result = await run(
      [...installer.list, '--marketplace', marketplace],
      interactive
        ? (installer.removalCheckTimeoutMs ?? CHECK_TIMEOUT_MS)
        : CODEX_REMOTE_CHECK_TIMEOUT_MS,
    );
    if (
      result.exitCode !== 0 ||
      result.stderr.includes('failed to list remote marketplace plugins')
    )
      return { ...result, exitCode: 1 };
    try {
      const parsed: unknown = JSON.parse(result.stdout);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !('installed' in parsed) ||
        !Array.isArray(parsed.installed) ||
        installer.status(result.stdout) === 'unknown'
      )
        return { ...result, exitCode: 1 };
      const expected = `sonarqube@${marketplace}`;
      const entries: unknown[] = parsed.installed;
      installed.push(
        ...entries.filter(
          (entry: unknown) =>
            entry &&
            typeof entry === 'object' &&
            'pluginId' in entry &&
            entry.pluginId === expected,
        ),
      );
    } catch {
      return { ...result, exitCode: 1 };
    }
  }
  return { exitCode: 0, stdout: JSON.stringify({ installed }), stderr: '' };
}

function installedPluginListed(installer: PluginInstaller, output: string): boolean {
  try {
    return installer.status(output) === 'installed';
  } catch {
    return false;
  }
}

const installer: PluginInstaller = {
  removalArgs: (output) => {
    const entry = singlePluginEntry(output, 'pluginId', true);
    if (entry?.installPolicy === 'INSTALLED_BY_DEFAULT') {
      return {
        reason:
          'SonarQube plugin is installed by default in Codex and cannot be uninstalled; it has been left unchanged.',
      };
    }
    if (
      !entry ||
      typeof entry.pluginId !== 'string' ||
      !/^sonarqube@[a-zA-Z0-9._-]+$/.test(entry.pluginId)
    )
      return undefined;
    return ['plugin', 'remove', entry.pluginId];
  },
  command: 'codex',
  removalCheckTimeoutMs: 5_000,
  list: ['plugin', 'list', '--json'],
  install: [
    ['plugin', 'marketplace', 'add', PLUGIN_REPOSITORY],
    ['plugin', 'add', 'sonarqube@sonar'],
  ],
  status: codexStatus,
  listPlugins: (run) => listAgentPlugins(installer, run),
  listPluginsForRemoval: (run, interactive) => listPluginsForRemoval(installer, run, interactive),
  bundle: {
    ownedVersion: (output) => ownedEntryVersion(output, 'pluginId', OWNED_PLUGIN_ID, true),
    // Re-adding an already registered marketplace succeeds, so registration needs no check.
    install: (bundle) =>
      Promise.resolve([
        ['plugin', 'marketplace', 'add', bundle.marketplaceRoot],
        ['plugin', 'add', OWNED_PLUGIN_ID],
      ]),
    // Adding the plugin again copies the staged version into Codex's cache.
    refresh: () => [['plugin', 'add', OWNED_PLUGIN_ID]],
    cleanupAfterRemoval: (output) =>
      ownedEntryVersion(output, 'pluginId', OWNED_PLUGIN_ID, true) === undefined
        ? []
        : [['plugin', 'marketplace', 'remove', AGENT_PLUGINS_MARKETPLACE_NAME]],
  },
};
export const codexPluginInstaller = installer;
