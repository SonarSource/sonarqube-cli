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

// Cursor has no non-interactive plugin installer, so the CLI materializes the plugin bundle
// from the latest sonarqube-agent-plugins GitHub release into Cursor's local plugin folder.
// The CLI only updates or removes a copy whose ownership marker and file digest still match.

import { createHash, randomUUID } from 'node:crypto';
import {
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
import { dirname, join, resolve, sep } from 'node:path';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import { AGENT_PLUGINS_BUNDLE_URL, CURSOR_CONFIG_DIR } from '@/core/config-constants.ts';
import { readTarGzTree, type TarTreeEntry, UnsafeTarArchiveError } from '@/core/io/tar.ts';
import { fetchAnonymous } from '@/core/server/fetch.ts';
import type { Console } from '@/core/ui/console.ts';

const PLUGIN_NAME = 'sonarqube';
const MARKER_FILE = '.sonarqube-cli-install.json';
const BUNDLE_MANIFEST = '.cursor-plugin/plugin.json';
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_BUNDLE_BYTES = 10_485_760; // 10 MiB compressed
const MAX_ARCHIVE_BYTES = 52_428_800; // 50 MiB uncompressed
const MAX_ARCHIVE_ENTRIES = 2_000;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

type Discovery =
  | { kind: 'none' }
  | { kind: 'owned'; version: string }
  | { kind: 'modified' }
  | { kind: 'foreign' }
  | { kind: 'marketplace' }
  | { kind: 'unsafe' };

interface Marker {
  version: string;
  digest: string;
}

interface Bundle {
  version: string;
  entries: TarTreeEntry[];
}

function pluginPaths(root: string) {
  const plugins = join(root, CURSOR_CONFIG_DIR, 'plugins');
  const local = join(plugins, 'local');
  return { local, cache: join(plugins, 'cache'), target: join(local, PLUGIN_NAME) };
}

function isRealDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function manifestName(dir: string): string | undefined {
  for (const manifest of [BUNDLE_MANIFEST, 'plugin.json']) {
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

/** Digest over every regular file except the marker; undefined when the tree holds anything else. */
function treeDigest(root: string): string | undefined {
  const files: string[] = [];
  const walk = (relative: string): boolean => {
    for (const name of readdirSync(join(root, relative))) {
      const child = relative ? `${relative}/${name}` : name;
      const stat = lstatSync(join(root, child));
      if (stat.isDirectory()) {
        if (!walk(child)) return false;
      } else if (stat.isFile()) {
        if (child !== MARKER_FILE) files.push(child);
      } else {
        return false;
      }
    }
    return true;
  };
  if (!walk('')) return undefined;
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    const content = createHash('sha256')
      .update(readFileSync(join(root, file)))
      .digest('hex');
    hash.update(`${file}\0${content}\n`);
  }
  return hash.digest('hex');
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
      typeof parsed.digest === 'string' &&
      SEMVER.test(parsed.version)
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
      return treeDigest(target) === marker.digest
        ? { kind: 'owned', version: marker.version }
        : { kind: 'modified' };
    }
  } else if (targetStat) {
    // A link or file at our path belongs to someone else; never write through it.
    return manifestName(target) === PLUGIN_NAME ? { kind: 'foreign' } : { kind: 'unsafe' };
  }

  if (localStat) {
    for (const name of readdirSync(local)) {
      if (!name.startsWith('.') && manifestName(join(local, name)) === PLUGIN_NAME) {
        return { kind: 'foreign' };
      }
    }
  }
  if (isRealDirectory(cache)) {
    for (const marketplace of readdirSync(cache)) {
      if (existsSync(join(cache, marketplace, PLUGIN_NAME))) return { kind: 'marketplace' };
    }
  }
  return { kind: 'none' };
}

function compareVersions(a: string, b: string): number {
  const left = SEMVER.exec(a)?.slice(1).map(Number) ?? [];
  const right = SEMVER.exec(b)?.slice(1).map(Number) ?? [];
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

async function downloadBundle(): Promise<Bundle> {
  const response = await fetchAnonymous(AGENT_PLUGINS_BUNDLE_URL, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new CommandFailedError(`Could not download the plugin bundle (HTTP ${response.status}).`);
  }
  const declaredLength = Number(response.headers.get('content-length') ?? 0);
  if (declaredLength > MAX_BUNDLE_BYTES) {
    throw new CommandFailedError('The plugin bundle is larger than expected.');
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_BUNDLE_BYTES) {
    throw new CommandFailedError('The plugin bundle is larger than expected.');
  }
  const entries = readTarGzTree(bytes, {
    maxArchiveBytes: MAX_ARCHIVE_BYTES,
    maxEntries: MAX_ARCHIVE_ENTRIES,
  });
  if (entries.some((entry) => entry.path === MARKER_FILE)) {
    throw new UnsafeTarArchiveError('The plugin bundle contains a reserved file.');
  }
  const manifest = entries.find((entry) => entry.path === BUNDLE_MANIFEST && entry.type === 'file');
  let parsed: unknown;
  try {
    parsed = manifest ? JSON.parse(manifest.data.toString('utf-8')) : undefined;
  } catch {
    parsed = undefined;
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('name' in parsed) ||
    !('version' in parsed) ||
    parsed.name !== PLUGIN_NAME ||
    typeof parsed.version !== 'string' ||
    !SEMVER.test(parsed.version)
  ) {
    throw new CommandFailedError('The plugin bundle does not contain a valid Cursor manifest.');
  }
  return { version: parsed.version, entries };
}

function writeTree(staging: string, entries: TarTreeEntry[]): void {
  const stagingRoot = resolve(staging);
  for (const entry of entries) {
    const destination = resolve(stagingRoot, ...entry.path.split('/'));
    // readTarTree already rejects escaping paths; re-check at the write boundary.
    if (!destination.startsWith(stagingRoot + sep)) {
      throw new UnsafeTarArchiveError('Archive contains an unsafe path.');
    }
    if (entry.type === 'directory') {
      mkdirSync(destination, { recursive: true });
    } else {
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, entry.data, { flag: 'wx' });
    }
  }
}

/** Stage the bundle next to the target and swap it in, restoring the previous copy on failure. */
function publish(root: string, bundle: Bundle, replace: boolean): void {
  const { local, target } = pluginPaths(root);
  mkdirSync(local, { recursive: true });
  if (!isRealDirectory(local)) {
    throw new CommandFailedError('Cursor’s local plugin folder is not a directory.');
  }
  const staging = mkdtempSync(join(local, '.sonarqube-staging-'));
  try {
    writeTree(staging, bundle.entries);
    const digest = treeDigest(staging);
    if (!digest) throw new UnsafeTarArchiveError('The plugin bundle could not be staged.');
    const marker: Marker = { version: bundle.version, digest };
    writeFileSync(join(staging, MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`);

    if (!replace) {
      renameSync(staging, target);
      return;
    }
    const previous = join(local, `.sonarqube-previous-${randomUUID()}`);
    renameSync(target, previous);
    try {
      renameSync(staging, target);
    } catch (error) {
      renameSync(previous, target);
      throw error;
    }
    rmSync(previous, { recursive: true, force: true });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function describeFailure(error: unknown): string {
  if (error instanceof UnsafeTarArchiveError) {
    return `The plugin bundle was rejected: ${error.message}`;
  }
  if (error instanceof CommandFailedError) return error.message;
  if (error instanceof Error && error.name === 'TimeoutError') {
    return 'Downloading the plugin bundle timed out.';
  }
  return 'Could not download or install the plugin bundle. Check your network access.';
}

/** Install or update the CLI-owned copy; existing user, marketplace, or edited copies stay untouched. */
export async function ensureCursorPlugin(
  root: string,
  console: Console,
): Promise<boolean | string> {
  let found: Discovery;
  try {
    found = discover(root);
  } catch {
    found = { kind: 'unsafe' };
  }
  switch (found.kind) {
    case 'foreign':
    case 'marketplace':
    case 'modified':
      console.text('     SonarQube plugin already installed');
      return true;
    case 'unsafe': {
      const reason = 'Cursor’s plugin folder could not be inspected safely.';
      console.warn(`SonarQube plugin could not be installed: ${reason}`);
      return reason;
    }
    case 'none':
    case 'owned':
      break;
  }

  let bundle: Bundle;
  try {
    bundle = await downloadBundle();
  } catch (error) {
    if (found.kind === 'owned') {
      // Keep the working copy when the update check is unavailable.
      console.text('     SonarQube plugin already installed');
      return true;
    }
    const reason = describeFailure(error);
    console.warn(`SonarQube plugin could not be installed: ${reason}`);
    return reason;
  }
  if (found.kind === 'owned' && compareVersions(bundle.version, found.version) <= 0) {
    console.text('     SonarQube plugin already installed');
    return true;
  }

  try {
    // Re-check right before writing so a copy added meanwhile is never overwritten.
    const current = discover(root);
    const replace = found.kind === 'owned';
    const unchanged =
      found.kind === 'owned'
        ? current.kind === 'owned' && current.version === found.version
        : current.kind === 'none';
    if (!unchanged) {
      throw new CommandFailedError('The Cursor plugin folder changed during installation.');
    }
    publish(root, bundle, replace);
    const verified = discover(root);
    if (verified.kind !== 'owned' || verified.version !== bundle.version) {
      throw new CommandFailedError('Installation could not be verified.');
    }
  } catch (error) {
    const reason = describeFailure(error);
    console.warn(`SonarQube plugin could not be installed: ${reason}`);
    return reason;
  }
  console.text(
    found.kind === 'owned'
      ? `     SonarQube plugin updated to ${bundle.version}. Reload the Cursor window to load its skills.`
      : '     SonarQube plugin installed. Reload the Cursor window to load its skills.',
  );
  console.text(
    '     If your organization blocks local plugins, run /add-plugin sonarqube in Cursor.',
  );
  return true;
}

/** Customize check: only an intact CLI-owned copy is offered for removal. */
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
    case 'modified':
      return 'SonarQube plugin files in Cursor were modified after installation and were left unchanged.';
    case 'owned': {
      const { version } = found;
      // A throw inside the executor rejects the promise.
      return () =>
        new Promise<void>((resolve) => {
          removeOwnedPlugin(root, version);
          resolve();
        });
    }
  }
}

function removeOwnedPlugin(root: string, version: string): void {
  const current = discover(root);
  if (current.kind !== 'owned' || current.version !== version) {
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
