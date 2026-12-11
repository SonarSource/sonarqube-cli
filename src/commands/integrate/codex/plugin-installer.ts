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

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { resolveCodexConfigDir } from '@/core/host/environment/agent-config-dir.ts';
import { ProcessTimedOutError, type SpawnResult } from '@/core/process/process.ts';

import {
  CHECK_TIMEOUT_MS,
  INSTALL_TIMEOUT_MS,
  jsonPluginStatus,
  PLUGIN_REPOSITORY,
  type PluginInstaller,
  type PluginInstallOutcome,
  type PluginStatus,
  type RunAgentCommand,
} from '../_common/agent-plugin-types.ts';
import { singlePluginEntry } from '../_common/agent-plugin-types.ts';

const LOCAL_MARKETPLACE = 'sonar';
const OFFICIAL_PLUGIN = 'sonarqube@openai-curated-remote';
const LOCAL_PLUGIN = `sonarqube@${LOCAL_MARKETPLACE}`;
// Codex itself waits up to 60 seconds for its remote catalog.
const OFFICIAL_ADD_TIMEOUT_MS = 75_000;

/**
 * Codex keeps a local copy of each plugin installed from its remote catalog. Listing that catalog
 * takes over a minute, so this cache is the cheap way to tell whether the official copy exists.
 */
function officialPluginCached(): boolean {
  const codexHome = resolveCodexConfigDir();
  return existsSync(join(codexHome, 'plugins', 'cache', 'openai-curated-remote', 'sonarqube'));
}

function codexStatus(output: string): PluginStatus {
  const parsed: unknown = JSON.parse(output);
  if (!parsed || typeof parsed !== 'object' || !('installed' in parsed)) return 'unknown';
  return jsonPluginStatus(JSON.stringify(parsed.installed), 'pluginId');
}
// Non-interactive removal checks allow for Codex's own 60-second remote catalog wait.
const CODEX_REMOTE_CHECK_TIMEOUT_MS = 75_000;

/** Installed entries for one plugin id, or undefined when the list is not recognisable. */
function installedEntries(output: string, pluginId: string): unknown[] | undefined {
  try {
    const parsed: unknown = JSON.parse(output);
    if (!parsed || typeof parsed !== 'object' || !('installed' in parsed)) return undefined;
    if (!Array.isArray(parsed.installed)) return undefined;
    const entries: unknown[] = parsed.installed;
    return entries.filter(
      (entry: unknown) =>
        !!entry && typeof entry === 'object' && 'pluginId' in entry && entry.pluginId === pluginId,
    );
  } catch {
    return undefined;
  }
}

const FAILED_LIST: SpawnResult = { exitCode: 1, stdout: '', stderr: '' };

/**
 * Checks our "sonar" marketplace first, using the same source check as installing, and only then
 * the slow remote catalog, so a copy from our marketplace never waits on it.
 */
async function listPluginsForRemoval(
  installer: PluginInstaller,
  run: RunAgentCommand,
  interactive: boolean,
): Promise<SpawnResult> {
  const marketplace = await localMarketplace(run);
  if (!marketplace) return FAILED_LIST;
  if (marketplace === 'ours' || marketplace === 'unknown') {
    const local = await run(
      [...installer.list, '--marketplace', LOCAL_MARKETPLACE],
      CHECK_TIMEOUT_MS,
    );
    if (local.exitCode !== 0) return FAILED_LIST;
    const entries = installedEntries(local.stdout, LOCAL_PLUGIN);
    if (!entries) return FAILED_LIST;
    if (entries.length > 0) {
      return { exitCode: 0, stdout: JSON.stringify({ installed: entries }), stderr: '' };
    }
  }
  const remote = await run(
    [...installer.list, '--marketplace', 'openai-curated-remote'],
    interactive
      ? (installer.removalCheckTimeoutMs ?? CHECK_TIMEOUT_MS)
      : CODEX_REMOTE_CHECK_TIMEOUT_MS,
  );
  if (remote.exitCode !== 0 || remote.stderr.includes('failed to list remote marketplace plugins'))
    return FAILED_LIST;
  const entries = installedEntries(remote.stdout, OFFICIAL_PLUGIN);
  return entries
    ? { exitCode: 0, stdout: JSON.stringify({ installed: entries }), stderr: '' }
    : FAILED_LIST;
}

/** Normalizes GitHub HTTPS/SSH URLs so equivalent spellings of our repository compare equal. */
function normalizeRepositoryUrl(url: string): string {
  let normalized = url
    .trim()
    .toLowerCase()
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/^ssh:\/\/git@github\.com\//, 'https://github.com/');
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized.endsWith('.git') ? normalized.slice(0, -'.git'.length) : normalized;
}

const EXPECTED_MARKETPLACE_SOURCE = normalizeRepositoryUrl(
  `https://github.com/${PLUGIN_REPOSITORY}`,
);

/** Older Codex versions omit `marketplaceSource`, so a missing source is unknown rather than foreign. */
function classifyMarketplace(entry: Record<string, unknown>): 'ours' | 'foreign' | 'unknown' {
  const source: unknown = entry.marketplaceSource;
  if (
    !source ||
    typeof source !== 'object' ||
    !('source' in source) ||
    typeof source.source !== 'string'
  )
    return 'unknown';
  const isOurs =
    'sourceType' in source &&
    source.sourceType === 'git' &&
    normalizeRepositoryUrl(source.source) === EXPECTED_MARKETPLACE_SOURCE;
  return isOurs ? 'ours' : 'foreign';
}

type LocalMarketplace = 'ours' | 'foreign' | 'unknown' | 'absent';

/** Classifies the "sonar" marketplace from the local registration list, or undefined if unreadable. */
async function localMarketplace(run: RunAgentCommand): Promise<LocalMarketplace | undefined> {
  const result = await run(['plugin', 'marketplace', 'list', '--json'], CHECK_TIMEOUT_MS);
  if (result.exitCode !== 0) return undefined;
  const catalog: unknown = JSON.parse(result.stdout);
  if (
    !catalog ||
    typeof catalog !== 'object' ||
    !('marketplaces' in catalog) ||
    !Array.isArray(catalog.marketplaces)
  )
    return undefined;
  const registered = catalog.marketplaces.find(
    (entry: unknown): entry is Record<string, unknown> =>
      !!entry && typeof entry === 'object' && 'name' in entry && entry.name === LOCAL_MARKETPLACE,
  );
  return registered ? classifyMarketplace(registered) : 'absent';
}

async function listedInLocalMarketplace(run: RunAgentCommand): Promise<boolean> {
  const result = await run(
    ['plugin', 'list', '--json', '--marketplace', LOCAL_MARKETPLACE],
    CHECK_TIMEOUT_MS,
  );
  try {
    return result.exitCode === 0 && codexStatus(result.stdout) === 'installed';
  } catch {
    return false;
  }
}

async function installOfficial(run: RunAgentCommand): Promise<boolean> {
  try {
    // Re-adding an installed plugin is a no-op, so the slow remote catalog is never listed.
    return (await run(['plugin', 'add', OFFICIAL_PLUGIN], OFFICIAL_ADD_TIMEOUT_MS)).exitCode === 0;
  } catch (error) {
    if (error instanceof ProcessTimedOutError) return false;
    throw error;
  }
}

/**
 * Codex lists the remote catalog slowly, so only the local "sonar" marketplace is inspected. The
 * plugin installs from the official catalog and falls back to our marketplace, for example when
 * Codex is not signed in to ChatGPT.
 */
async function ensureCodexPlugin(run: RunAgentCommand): Promise<PluginInstallOutcome> {
  const marketplace = await localMarketplace(run);
  if (!marketplace) return { reason: 'Could not list Codex plugin marketplaces.' };
  // An unknown source may still be ours, so check it to avoid adding the official copy alongside.
  const inspectLocal = marketplace === 'ours' || marketplace === 'unknown';
  if (inspectLocal && (await listedInLocalMarketplace(run))) return 'already-installed';
  const officialCached = officialPluginCached();
  if (await installOfficial(run)) return officialCached ? 'already-installed' : 'installed';
  if (officialCached) {
    return {
      reason:
        'Codex could not reach its official marketplace, where the SonarQube plugin appears to be installed already, so a second copy was not added.',
    };
  }

  if (marketplace === 'foreign' || marketplace === 'unknown') {
    return {
      reason: `Codex could not install the plugin from its official marketplace, and the "sonar" marketplace ${marketplace === 'foreign' ? 'is registered from another source' : 'has no recognizable source'}. To use the SonarSource marketplace instead, first remove that one with \`codex plugin marketplace remove sonar\`.`,
    };
  }
  const fallback = [
    ...(marketplace === 'absent' ? [['plugin', 'marketplace', 'add', PLUGIN_REPOSITORY]] : []),
    ['plugin', 'add', LOCAL_PLUGIN],
  ];
  for (const args of fallback) {
    if ((await run(args, INSTALL_TIMEOUT_MS)).exitCode !== 0) {
      return {
        reason:
          'codex could not install the plugin. Check authentication or confirmation by running it manually.',
      };
    }
  }
  return (await listedInLocalMarketplace(run))
    ? 'installed'
    : { reason: 'Installation could not be verified; the installer may require confirmation.' };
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
  manualRemoval: [`codex plugin remove ${OFFICIAL_PLUGIN}`],
  list: ['plugin', 'list', '--json'],
  install: [
    ['plugin', 'marketplace', 'add', PLUGIN_REPOSITORY],
    ['plugin', 'add', LOCAL_PLUGIN],
  ],
  manualInstructions: [
    `codex plugin add ${OFFICIAL_PLUGIN}`,
    'Without a ChatGPT sign-in, use the SonarSource marketplace:',
    `codex plugin marketplace add ${PLUGIN_REPOSITORY}`,
    `codex plugin add ${LOCAL_PLUGIN}`,
  ],
  status: codexStatus,
  ensureInstalled: ensureCodexPlugin,
  listPluginsForRemoval: (run, interactive) => listPluginsForRemoval(installer, run, interactive),
};
export const codexPluginInstaller = installer;
