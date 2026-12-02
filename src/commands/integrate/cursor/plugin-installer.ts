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

// Cursor has no non-interactive plugin installer, so the CLI copies its staged, signed plugin
// bundle into Cursor's local plugin folder. An ownership marker records the version and a digest;
// the CLI restores its copy when the files no longer match, and never touches other copies.

import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { CliError, CommandFailedError } from '@/core/commands/command-error.ts';
import { CURSOR_CONFIG_DIR } from '@/core/config-constants.ts';
import {
  AGENT_PLUGIN_NAME,
  type AgentPluginsBundle,
  type AgentPluginsBundleOptions,
  ensureAgentPluginsBundle,
  treeDigest,
} from '@/core/host/install/agent-plugins.ts';
import type { Console } from '@/core/ui/console.ts';

const MARKER_FILE = '.sonarqube-cli-install.json';
const MANIFESTS = ['.cursor-plugin/plugin.json', 'plugin.json'];

type EnsureBundle = (options: AgentPluginsBundleOptions) => Promise<AgentPluginsBundle>;

type Discovery =
  | { kind: 'none' }
  | { kind: 'owned'; version: string; intact: boolean }
  | { kind: 'foreign' }
  | { kind: 'marketplace' }
  | { kind: 'unsafe' };

interface Marker {
  version: string;
  digest: string;
}

function pluginPaths(root: string) {
  const plugins = join(root, CURSOR_CONFIG_DIR, 'plugins');
  const local = join(plugins, 'local');
  return { local, cache: join(plugins, 'cache'), target: join(local, AGENT_PLUGIN_NAME) };
}

function manifestName(dir: string): string | undefined {
  for (const manifest of MANIFESTS) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, manifest), 'utf-8'));
      if (parsed && typeof parsed === 'object' && 'name' in parsed) {
        return typeof parsed.name === 'string' ? parsed.name : undefined;
      }
    } catch {
      // Missing or unreadable manifests do not identify the plugin.
    }
  }
  return undefined;
}

function readMarker(target: string): Marker | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(target, MARKER_FILE), 'utf-8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      'version' in parsed &&
      'digest' in parsed &&
      typeof parsed.version === 'string' &&
      typeof parsed.digest === 'string'
    ) {
      return { version: parsed.version, digest: parsed.digest };
    }
  } catch {
    // An absent or malformed marker means the CLI does not own this copy.
  }
  return undefined;
}

function discover(root: string): Discovery {
  const { local, cache, target } = pluginPaths(root);
  const localStat = lstatSync(local, { throwIfNoEntry: false });
  if (localStat && !localStat.isDirectory()) return { kind: 'unsafe' };

  const targetStat = lstatSync(target, { throwIfNoEntry: false });
  if (targetStat?.isDirectory()) {
    const marker = readMarker(target);
    if (marker) {
      return {
        kind: 'owned',
        version: marker.version,
        intact: treeDigest(target, MARKER_FILE) === marker.digest,
      };
    }
  } else if (targetStat) {
    // A link or file at our path belongs to someone else; never write through it.
    return manifestName(target) === AGENT_PLUGIN_NAME ? { kind: 'foreign' } : { kind: 'unsafe' };
  }

  if (localStat) {
    for (const name of readdirSync(local)) {
      if (!name.startsWith('.') && manifestName(join(local, name)) === AGENT_PLUGIN_NAME) {
        return { kind: 'foreign' };
      }
    }
  }
  if (lstatSync(cache, { throwIfNoEntry: false })?.isDirectory()) {
    for (const marketplace of readdirSync(cache)) {
      if (existsSync(join(cache, marketplace, AGENT_PLUGIN_NAME))) return { kind: 'marketplace' };
    }
  }
  return { kind: 'none' };
}

/** Copy the staged bundle next to the target and swap it in, keeping the previous copy on failure. */
function publish(root: string, bundle: AgentPluginsBundle, replace: boolean): void {
  const { local, target } = pluginPaths(root);
  mkdirSync(local, { recursive: true });
  if (!lstatSync(local).isDirectory()) {
    throw new CommandFailedError('Cursor’s local plugin folder is not a directory.');
  }
  const staging = mkdtempSync(join(local, '.sonarqube-staging-'));
  try {
    const copy = join(staging, AGENT_PLUGIN_NAME);
    cpSync(bundle.pluginDir, copy, { recursive: true, errorOnExist: true, force: false });
    const digest = treeDigest(copy, MARKER_FILE);
    if (!digest)
      throw new CommandFailedError('The SonarQube plugin could not be copied for Cursor.');
    const marker: Marker = { version: bundle.version, digest };
    writeFileSync(join(copy, MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`);

    if (!replace) {
      renameSync(copy, target);
      return;
    }
    const previous = join(local, `.sonarqube-previous-${randomUUID()}`);
    renameSync(target, previous);
    try {
      renameSync(copy, target);
    } catch (error) {
      renameSync(previous, target);
      throw error;
    }
    rmSync(previous, { recursive: true, force: true });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function describe(error: unknown): string {
  return error instanceof CliError
    ? error.message
    : 'Could not copy the SonarQube plugin into Cursor’s plugin folder.';
}

/** Install, update or restore the CLI's copy; copies from other sources stay untouched. */
export async function ensureCursorPlugin(
  root: string,
  console: Console,
  ensureBundle: EnsureBundle = ensureAgentPluginsBundle,
): Promise<boolean | string> {
  const fail = (reason: string): string => {
    console.warn(`SonarQube plugin could not be installed: ${reason}`);
    return reason;
  };
  let found: Discovery;
  try {
    found = discover(root);
  } catch {
    found = { kind: 'unsafe' };
  }
  if (found.kind === 'foreign' || found.kind === 'marketplace') {
    console.text('     SonarQube plugin already installed in Cursor from another source');
    return true;
  }
  if (found.kind === 'unsafe') return fail('Cursor’s plugin folder could not be inspected safely.');

  let bundle: AgentPluginsBundle;
  try {
    bundle = await ensureBundle({ console });
  } catch (error) {
    return fail(describe(error));
  }
  if (found.kind === 'owned' && found.intact && found.version === bundle.version) {
    console.text('     SonarQube plugin already installed');
    return true;
  }

  try {
    // Re-check right before writing so a copy added meanwhile is never overwritten.
    const current = discover(root);
    if (current.kind !== found.kind) {
      throw new CommandFailedError('The Cursor plugin folder changed during installation.');
    }
    publish(root, bundle, found.kind === 'owned');
    const verified = discover(root);
    if (verified.kind !== 'owned' || !verified.intact || verified.version !== bundle.version) {
      throw new CommandFailedError('Installation could not be verified.');
    }
  } catch (error) {
    return fail(describe(error));
  }

  if (found.kind === 'none') {
    console.text('     SonarQube plugin installed. Reload the Cursor window to load its skills.');
  } else if (found.intact) {
    console.text(
      `     SonarQube plugin updated to ${bundle.releaseVersion}. Reload the Cursor window to load it.`,
    );
  } else {
    console.text(
      '     SonarQube plugin restored: its files were changed outside the SonarQube CLI.',
    );
  }
  console.text(
    '     If your organization blocks local plugins, run /add-plugin sonarqube in Cursor.',
  );
  return true;
}

/** Customize check: the CLI's copy is offered for removal; other copies are left to Cursor. */
export function inspectCursorPlugin(
  root: string,
): (() => Promise<void>) | null | string | undefined {
  let found: Discovery;
  try {
    found = discover(root);
  } catch {
    return undefined;
  }
  switch (found.kind) {
    case 'none':
      return null;
    case 'unsafe':
      return undefined;
    case 'marketplace':
      return 'SonarQube plugin is installed from the Cursor Marketplace; manage it in Cursor’s plugin settings.';
    case 'foreign':
      return 'SonarQube plugin in Cursor was not installed by the SonarQube CLI and was left unchanged.';
    case 'owned':
      // A throw inside the executor rejects the promise.
      return () =>
        new Promise<void>((resolve) => {
          removeOwnedPlugin(root);
          resolve();
        });
  }
}

function removeOwnedPlugin(root: string): void {
  if (discover(root).kind !== 'owned') {
    throw new CommandFailedError(
      'The installed SonarQube plugin changed or could not be identified. Check Cursor’s plugin settings.',
    );
  }
  const { local, target } = pluginPaths(root);
  const removing = join(local, `.sonarqube-removing-${randomUUID()}`);
  try {
    renameSync(target, removing);
    rmSync(removing, { recursive: true, force: true });
  } catch {
    throw new CommandFailedError(
      'Could not remove the SonarQube plugin from Cursor’s plugin folder.',
    );
  }
  if (discover(root).kind === 'owned') {
    throw new CommandFailedError(
      'Plugin removal could not be verified. Check Cursor’s plugin settings.',
    );
  }
}
