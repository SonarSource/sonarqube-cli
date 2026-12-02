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

import type { AgentPluginsBundle } from '@/core/host/install/agent-plugins.ts';
import type { SpawnResult } from '@/core/process/process.ts';

export const PLUGIN_REPOSITORY = 'SonarSource/sonarqube-agent-plugins';
export const CHECK_TIMEOUT_MS = 10_000;
export type PluginStatus = 'installed' | 'missing' | 'unknown';
export type RunAgentCommand = (args: string[], timeout: number) => Promise<SpawnResult>;

/** Installation from the CLI's pinned, signed plugin bundle instead of a public source. */
export interface BundleInstaller {
  /**
   * Release version (MAJOR.MINOR.PATCH) of the CLI's copy in the plugin list, or undefined when
   * the listed SonarQube plugin came from another source.
   */
  ownedVersion: (output: string) => string | undefined;
  install: (bundle: AgentPluginsBundle, run: RunAgentCommand) => Promise<string[][]>;
  /** Commands that make the agent pick up a newer staged bundle; empty when it reads the folder in place. */
  refresh: (bundle: AgentPluginsBundle) => string[][];
  /** Commands run after uninstalling the CLI's copy, such as unregistering its marketplace. */
  cleanupAfterRemoval: (output: string) => string[][];
}

export interface PluginInstaller {
  /** Present for agents that install the CLI's pinned bundle. `install` stays the manual fallback. */
  bundle?: BundleInstaller;
  command: string;
  list: string[];
  install: string[][];
  status: (output: string) => PluginStatus;
  listPlugins?: (run: RunAgentCommand) => Promise<SpawnResult>;
  listPluginsForRemoval?: (run: RunAgentCommand, interactive: boolean) => Promise<SpawnResult>;
  resolveInstallCommands?: (run: RunAgentCommand) => Promise<string[][] | undefined>;
  listFromWorkspace?: boolean;
  /** Keep interactive removal checks responsive when a remote catalog is slow. */
  removalCheckTimeoutMs?: number;
  removalArgs: (output: string) => string[] | { reason: string } | undefined;
}

export function jsonPluginStatus(output: string, key: string, claude = false): PluginStatus {
  const parsed: unknown = JSON.parse(output);
  if (!Array.isArray(parsed)) return 'unknown';
  if (
    !parsed.every(
      (entry: unknown) =>
        entry &&
        typeof entry === 'object' &&
        key in entry &&
        typeof (entry as Record<string, unknown>)[key] === 'string',
    )
  )
    return 'unknown';
  return parsed.some(
    (entry: Record<string, string>) =>
      entry[key].split('@')[0] === 'sonarqube' &&
      (!claude || entry.scope === 'user' || entry.scope === 'managed'),
  )
    ? 'installed'
    : 'missing';
}

/** Match one exact installed JSON entry; ambiguous lists must not be modified. */
export function singlePluginEntry(
  output: string,
  key: string,
  nested = false,
): Record<string, unknown> | undefined {
  const parsed: unknown = JSON.parse(output);
  const entries: unknown =
    nested && parsed && typeof parsed === 'object' && 'installed' in parsed
      ? parsed.installed
      : parsed;
  if (!Array.isArray(entries)) return undefined;
  const matches = entries.filter((entry: unknown): entry is Record<string, unknown> => {
    if (!entry || typeof entry !== 'object') return false;
    const value = (entry as Record<string, unknown>)[key];
    return typeof value === 'string' && value.split('@')[0] === 'sonarqube';
  });
  return matches.length === 1 ? matches[0] : undefined;
}

const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

/** Version of the JSON list entry whose `key` equals `value`, or undefined when absent. */
export function ownedEntryVersion(
  output: string,
  key: string,
  value: string,
  nested = false,
): string | undefined {
  const parsed: unknown = JSON.parse(output);
  const entries: unknown =
    nested && parsed && typeof parsed === 'object' && 'installed' in parsed
      ? parsed.installed
      : parsed;
  if (!Array.isArray(entries)) return undefined;
  const entry: unknown = entries.find(
    (candidate: unknown) =>
      candidate &&
      typeof candidate === 'object' &&
      (candidate as Record<string, unknown>)[key] === value,
  );
  if (!entry || typeof entry !== 'object' || !('version' in entry)) return undefined;
  return typeof entry.version === 'string' && RELEASE_VERSION.test(entry.version)
    ? entry.version
    : undefined;
}
