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

export const PLUGIN_REPOSITORY = 'SonarSource/sonarqube-agent-plugins';
export const CHECK_TIMEOUT_MS = 10_000;
export const INSTALL_TIMEOUT_MS = 60_000;
export type PluginStatus = 'installed' | 'missing' | 'unknown';
export type RunAgentCommand = (args: string[], timeout: number) => Promise<SpawnResult>;
export type PluginInstallOutcome = 'installed' | 'already-installed' | { reason: string };

export interface PluginInstaller {
  command: string;
  list: string[];
  install: string[][];
  status: (output: string) => PluginStatus;
  /**
   * Manual removal steps for a recorded plugin the removal check cannot confirm in time. Without
   * them, an unconfirmed plugin is left unchanged.
   */
  manualRemoval?: string[];
  /** Manual setup lines when they differ from the `install` commands. */
  manualInstructions?: string[];
  /** Replaces the list, install and verify steps for agents that need their own flow. */
  ensureInstalled?: (run: RunAgentCommand) => Promise<PluginInstallOutcome>;
  listPluginsForRemoval?: (run: RunAgentCommand, interactive: boolean) => Promise<SpawnResult>;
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
