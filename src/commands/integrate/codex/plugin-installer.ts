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

import {
  CHECK_TIMEOUT_MS,
  jsonPluginStatus,
  PLUGIN_REPOSITORY,
  type PluginInstaller,
  type PluginStatus,
  type RunAgentCommand,
} from '../_common/agent-plugin-types.ts';

// Codex can wait up to 60 seconds for its remote installed-plugin catalog.
const CODEX_REMOTE_CHECK_TIMEOUT_MS = 75_000;
function codexStatus(output: string): PluginStatus {
  const parsed: unknown = JSON.parse(output);
  if (!parsed || typeof parsed !== 'object' || !('installed' in parsed)) return 'unknown';
  return jsonPluginStatus(JSON.stringify(parsed.installed), 'pluginId');
}
async function listAgentPlugins(
  installer: PluginInstaller,
  run: RunAgentCommand,
): Promise<SpawnResult> {
  const local = await run([...installer.list, '--marketplace', 'sonar'], CHECK_TIMEOUT_MS);
  if (local.exitCode === 0 && installedPluginListed(installer, local.stdout)) return local;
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

function installedPluginListed(installer: PluginInstaller, output: string): boolean {
  try {
    return installer.status(output) === 'installed';
  } catch {
    return false;
  }
}

/** Normalizes GitHub HTTPS/SSH URLs so equivalent spellings of our repository compare equal. */
function normalizeRepositoryUrl(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/^ssh:\/\/git@github\.com\//, 'https://github.com/')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
}

const EXPECTED_MARKETPLACE_SOURCE = normalizeRepositoryUrl(
  `https://github.com/${PLUGIN_REPOSITORY}`,
);

function isOurMarketplace(entry: Record<string, unknown>): boolean {
  const source: unknown = entry.marketplaceSource;
  return (
    !!source &&
    typeof source === 'object' &&
    'sourceType' in source &&
    'source' in source &&
    source.sourceType === 'git' &&
    typeof source.source === 'string' &&
    normalizeRepositoryUrl(source.source) === EXPECTED_MARKETPLACE_SOURCE
  );
}

async function resolveInstallCommands(
  installer: PluginInstaller,
  run: RunAgentCommand,
): Promise<string[][] | { reason: string } | undefined> {
  const result = await run(['plugin', 'marketplace', 'list', '--json'], CHECK_TIMEOUT_MS);
  const catalog: unknown = result.exitCode === 0 ? JSON.parse(result.stdout) : null;
  if (
    !catalog ||
    typeof catalog !== 'object' ||
    !('marketplaces' in catalog) ||
    !Array.isArray(catalog.marketplaces)
  )
    return undefined;
  const registered = catalog.marketplaces.find(
    (entry: unknown): entry is Record<string, unknown> =>
      !!entry && typeof entry === 'object' && 'name' in entry && entry.name === 'sonar',
  );
  if (!registered) return installer.install;
  if (isOurMarketplace(registered)) return installer.install.slice(1);
  return {
    reason: `A Codex marketplace named "sonar" is registered from another source, so the SonarQube plugin was not installed from it.`,
  };
}

const installer: PluginInstaller = {
  command: 'codex',
  list: ['plugin', 'list', '--json'],
  install: [
    ['plugin', 'marketplace', 'add', PLUGIN_REPOSITORY],
    ['plugin', 'add', 'sonarqube@sonar'],
  ],
  status: codexStatus,
  listPlugins: (run) => listAgentPlugins(installer, run),
  resolveInstallCommands: (run) => resolveInstallCommands(installer, run),
};
export const codexPluginInstaller = installer;
