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

import { ProcessTimedOutError } from '@/core/process/process.ts';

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

const LOCAL_MARKETPLACE = 'sonar';
const OFFICIAL_PLUGIN = 'sonarqube@openai-curated-remote';
const LOCAL_PLUGIN = `sonarqube@${LOCAL_MARKETPLACE}`;

function codexStatus(output: string): PluginStatus {
  const parsed: unknown = JSON.parse(output);
  if (!parsed || typeof parsed !== 'object' || !('installed' in parsed)) return 'unknown';
  return jsonPluginStatus(JSON.stringify(parsed.installed), 'pluginId');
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
    return (await run(['plugin', 'add', OFFICIAL_PLUGIN], INSTALL_TIMEOUT_MS)).exitCode === 0;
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
  if (await installOfficial(run)) return 'installed';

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
  command: 'codex',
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
};
export const codexPluginInstaller = installer;
