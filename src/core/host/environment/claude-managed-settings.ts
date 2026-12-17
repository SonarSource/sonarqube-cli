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

import { readdirSync, readFileSync } from 'node:fs';
import { join, win32 } from 'node:path';

import logger from '@/core/observability/logger.ts';

import type { ManagedHooksPolicy, ManagedSettingState } from './managed-hooks.ts';

type BlockingSetting = 'allowManagedHooksOnly' | 'disableAllHooks';

const SONARQUBE_CLAUDE_PLUGIN = 'sonarqube@claude-plugins-official';

interface DetectionOptions {
  platform?: NodeJS.Platform;
  rootDirectory?: string;
}

export function claudeManagedSettingsRoot(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  if (platform === 'win32') return win32.join('C:', 'Program Files', 'ClaudeCode');
  return '/etc/claude-code';
}

function readSettings(path: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Do not log parser errors: they can include managed configuration values.
  }
  logger.debug(`Cannot read Claude Code managed settings from ${path}`);
  return {};
}

function settingState(
  files: Array<{ path: string; settings: Record<string, unknown> }>,
  key: BlockingSetting,
): ManagedSettingState {
  let result: ManagedSettingState = { state: 'not-found' };
  for (const { path, settings } of files) {
    const value = settings[key];
    if (value === true || value === 'true') result = { state: 'on', source: path };
    else if (value === false || value === 'false') result = { state: 'off', source: path };
  }
  return result;
}

function forceEnabledSonarPlugin(
  files: Array<{ settings: Record<string, unknown> }>,
): boolean {
  let enabled = false;
  for (const { settings } of files) {
    const plugins = settings.enabledPlugins;
    if (!plugins || typeof plugins !== 'object' || Array.isArray(plugins)) continue;
    const value = (plugins as Record<string, unknown>)[SONARQUBE_CLAUDE_PLUGIN];
    if (typeof value === 'boolean') enabled = value;
  }
  return enabled;
}

function dropIns(root: string): string[] {
  try {
    return readdirSync(join(root, 'managed-settings.d'))
      .filter((name) => !name.startsWith('.') && name.endsWith('.json'))
      .sort((a, b) => (a < b ? -1 : Number(a > b)))
      .map((name) => join(root, 'managed-settings.d', name));
  } catch {
    logger.debug(`Cannot read Claude Code managed settings drop-ins from ${root}`);
    return [];
  }
}

export function detectClaudeManagedHooks(options: DetectionOptions = {}): ManagedHooksPolicy {
  const root =
    options.rootDirectory ??
    process.env.__SQCLI_DEV_CLAUDE_MANAGED_SETTINGS_ROOT ??
    claudeManagedSettingsRoot(options.platform);
  const files = [join(root, 'managed-settings.json'), ...dropIns(root)].map((path) => ({
    path,
    settings: readSettings(path),
  }));
  const managedHooksOnly = settingState(files, 'allowManagedHooksOnly');
  const disableAllHooks = settingState(files, 'disableAllHooks');
  const sonarPluginForceEnabled = forceEnabledSonarPlugin(files);
  let blockingSetting: BlockingSetting | undefined;
  if (disableAllHooks.state === 'on') blockingSetting = 'disableAllHooks';
  else if (managedHooksOnly.state === 'on' && !sonarPluginForceEnabled)
    blockingSetting = 'allowManagedHooksOnly';
  return {
    settings: { allowManagedHooksOnly: managedHooksOnly, disableAllHooks },
    blocked: blockingSetting !== undefined,
    ...(blockingSetting ? { blockingSetting } : {}),
  };
}
