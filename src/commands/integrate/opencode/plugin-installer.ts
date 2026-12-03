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

import type { SpawnResult } from '@/core/process/process.ts';
import { stripAnsi } from '@/core/ui/colors.ts';

import {
  CHECK_TIMEOUT_MS,
  INSTALL_TIMEOUT_MS,
  PLUGIN_REPOSITORY,
  type PluginInstaller,
  type PluginInstallOutcome,
  type PluginStatus,
  type RunAgentCommand,
} from '../_common/agent-plugin-types.ts';

const LIST = ['plugin', 'list'];
const INSTALL = ['plugin', 'add', `github:${PLUGIN_REPOSITORY}#master`];
// OpenCode's plugin service reports no plugins until it has loaded after a cold start.
const COLD_START_LIST_ATTEMPTS = 6;
const COLD_START_LIST_DELAY_MS = 500;

function openCodeStatus(output: string): PluginStatus {
  const text = stripAnsi(output).trim();
  if (text === 'No plugins found') return 'missing';
  const [header, ...lines] = text.split(/\r?\n/);
  if (!/^ID\s+VERSION\s+SOURCE$/.test(header.trim()) || lines.length === 0) return 'unknown';
  const rows = lines.map((line) => line.trim().split(/\s+/));
  if (rows.some(([, , source]) => !source)) return 'unknown';
  return rows.some(([id]) => id === 'sonarqube') ? 'installed' : 'missing';
}

function isEmptyList(result: SpawnResult): boolean {
  return result.exitCode === 0 && stripAnsi(result.stdout).trim() === 'No plugins found';
}

/** Retries an empty list briefly, so a cold plugin service is not mistaken for no plugins. */
async function listPlugins(run: RunAgentCommand): Promise<SpawnResult> {
  let result = await run(LIST, CHECK_TIMEOUT_MS);
  for (let attempt = 1; attempt < COLD_START_LIST_ATTEMPTS && isEmptyList(result); attempt++) {
    await new Promise<void>((resolve) => setTimeout(resolve, COLD_START_LIST_DELAY_MS)); // NOSONAR: each retry waits for the plugin service to load.
    result = await run(LIST, CHECK_TIMEOUT_MS); // NOSONAR: each retry follows the previous result.
  }
  return result;
}

async function ensureOpenCodePlugin(run: RunAgentCommand): Promise<PluginInstallOutcome> {
  const listed = await listPlugins(run);
  if (listed.exitCode !== 0) {
    return {
      reason:
        'Could not list plugins with opencode. Check its version, sign-in, and network access.',
    };
  }
  const status = openCodeStatus(listed.stdout);
  if (status === 'installed') return 'already-installed';
  if (status === 'unknown') return { reason: 'Could not recognize the plugin list from opencode.' };

  const added = await run(INSTALL, INSTALL_TIMEOUT_MS);
  if (added.exitCode !== 0) {
    return {
      reason:
        'opencode could not install the plugin. Check authentication or confirmation by running it manually.',
    };
  }
  // OpenCode reports an existing configuration instead of changing it.
  if (/already configured/i.test(stripAnsi(`${added.stdout}\n${added.stderr}`))) {
    return 'already-installed';
  }
  const verified = await listPlugins(run);
  return verified.exitCode === 0 && openCodeStatus(verified.stdout) === 'installed'
    ? 'installed'
    : { reason: 'Installation could not be verified; the installer may require confirmation.' };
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
  list: LIST,
  install: [INSTALL],
  status: openCodeStatus,
  listFromWorkspace: true,
  ensureInstalled: ensureOpenCodePlugin,
};
