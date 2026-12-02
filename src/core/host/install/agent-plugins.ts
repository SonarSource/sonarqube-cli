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

// Downloads the pinned, signed SonarQube agent plugin bundle and stages it as a local
// marketplace that agent installers register:
//
//   <root>/.claude-plugin/marketplace.json   written by the CLI (name "sonarqube-cli")
//   <root>/sonarqube/                         the bundle, unpacked unchanged
//   <root>/.sonarqube-cli-bundle.json         version and digest of sonarqube/
//
// Some agents load <root>/sonarqube in place, so the path stays stable across versions and a
// copy whose files no longer match its digest is restored from the signed bundle.

import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import {
  AGENT_PLUGINS_DIR,
  SONARQUBE_AGENT_PLUGINS_DIST_PREFIX,
  SONARSOURCE_BINARIES_URL,
} from '@/core/config-constants.ts';
import {
  SONARQUBE_AGENT_PLUGINS_SIGNATURE,
  SONARQUBE_AGENT_PLUGINS_VERSION,
  SONARSOURCE_PUBLIC_KEY,
} from '@/core/host/install/signatures.ts';
import { downloadBinary, verifyPgpSignature } from '@/core/host/install/sonarsource-releases.ts';
import { readTarGzTree, type TarTreeEntry } from '@/core/io/tar.ts';
import type { Console } from '@/core/ui/console.ts';

export const AGENT_PLUGIN_NAME = 'sonarqube';
export const AGENT_PLUGINS_MARKETPLACE_NAME = 'sonarqube-cli';
const ARTIFACT_ID = 'sonarqube-agent-plugins';
const MARKETPLACE_FILE = join('.claude-plugin', 'marketplace.json');
const BUNDLE_MARKER = '.sonarqube-cli-bundle.json';
const PLUGIN_MANIFEST = 'plugin.json';
const MAX_BUNDLE_BYTES = 10_485_760; // 10 MiB compressed
const MAX_ARCHIVE_BYTES = 52_428_800; // 50 MiB uncompressed
const MAX_ARCHIVE_ENTRIES = 2_000;
const RELEASE_VERSION = /^(\d+\.\d+\.\d+)\.\d+$/;

/** A bundle version pinned in this CLI build, with its expected detached signature. */
export interface PinnedAgentPluginsBundle {
  version: string;
  signature: string;
  publicKey: string;
}

export interface AgentPluginsBundleOptions {
  console?: Console;
  /** Overrides for tests; production uses the pinned constants and the CLI data directory. */
  root?: string;
  pinned?: PinnedAgentPluginsBundle;
  download?: (url: string, destinationPath: string) => Promise<void>;
}

export interface AgentPluginsBundle {
  version: string;
  /** The plugin manifest's MAJOR.MINOR.PATCH, as agents report it. */
  releaseVersion: string;
  /** Folder to register as a local marketplace. */
  marketplaceRoot: string;
  /** Folder holding the plugin itself, for agents that install a plugin directory. */
  pluginDir: string;
  /** False when an intact copy of the pinned version was already staged. */
  freshlyInstalled: boolean;
}

interface BundleMarker {
  version: string;
  digest: string;
}

export function pinnedAgentPluginsBundle(): PinnedAgentPluginsBundle {
  return {
    version: SONARQUBE_AGENT_PLUGINS_VERSION,
    signature: SONARQUBE_AGENT_PLUGINS_SIGNATURE,
    publicKey: SONARSOURCE_PUBLIC_KEY,
  };
}

export function buildAgentPluginsDownloadUrl(version: string): string {
  return `${SONARSOURCE_BINARIES_URL}/${SONARQUBE_AGENT_PLUGINS_DIST_PREFIX}/${ARTIFACT_ID}-${version}.tar.gz`;
}

/**
 * Make sure the pinned plugin bundle is staged and intact, downloading and verifying it when
 * it is missing, outdated, or modified. The previous copy stays in place if anything fails.
 */
export async function ensureAgentPluginsBundle(
  options: AgentPluginsBundleOptions = {},
): Promise<AgentPluginsBundle> {
  const pinned = options.pinned ?? pinnedAgentPluginsBundle();
  if (!RELEASE_VERSION.test(pinned.version) || !pinned.signature.trim()) {
    throw new CommandFailedError(
      'This build of the SonarQube CLI has no SonarQube plugin pinned.',
      {
        remediationHint: 'Update the SonarQube CLI, then run the command again.',
      },
    );
  }
  const root = options.root ?? AGENT_PLUGINS_DIR;
  const result = (freshlyInstalled: boolean): AgentPluginsBundle => ({
    version: pinned.version,
    releaseVersion: RELEASE_VERSION.exec(pinned.version)?.[1] ?? pinned.version,
    marketplaceRoot: root,
    pluginDir: join(root, AGENT_PLUGIN_NAME),
    freshlyInstalled,
  });

  assertNotLinked(root);
  if (isIntact(root, pinned.version)) return result(false);

  const parent = dirname(root);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, '.agent-plugins-staging-'));
  try {
    const entries = await downloadVerified(staging, pinned, options);
    const stagedRoot = join(staging, 'root');
    writeTree(join(stagedRoot, AGENT_PLUGIN_NAME), entries);
    writeMarketplace(stagedRoot, pinned.version);
    const digest = treeDigest(join(stagedRoot, AGENT_PLUGIN_NAME));
    if (!digest) throw new CommandFailedError('The SonarQube plugin bundle could not be staged.');
    const marker: BundleMarker = { version: pinned.version, digest };
    writeFileSync(join(stagedRoot, BUNDLE_MARKER), `${JSON.stringify(marker, null, 2)}\n`);
    try {
      publish(stagedRoot, root);
    } catch {
      throw new CommandFailedError('Could not replace the staged SonarQube plugin.', {
        remediationHint: 'Close running agent sessions, then run the command again.',
      });
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  if (!isIntact(root, pinned.version)) {
    throw new CommandFailedError(
      'The SonarQube plugin bundle could not be verified after staging.',
    );
  }
  return result(true);
}

async function downloadVerified(
  staging: string,
  pinned: PinnedAgentPluginsBundle,
  options: AgentPluginsBundleOptions,
): Promise<TarTreeEntry[]> {
  const download = options.download ?? downloadBinary;
  const url = buildAgentPluginsDownloadUrl(pinned.version);
  const archivePath = join(staging, `${ARTIFACT_ID}.tar.gz`);
  const ascPath = `${archivePath}.asc`;
  const fetchBoth = () =>
    Promise.all([download(url, archivePath), download(`${url}.asc`, ascPath)]);
  try {
    await (options.console
      ? options.console.withSpinner(`Downloading SonarQube plugin ${pinned.version}`, fetchBoth)
      : fetchBoth());
  } catch {
    throw new CommandFailedError(`Could not download SonarQube plugin ${pinned.version}.`, {
      remediationHint: `Check access to ${SONARSOURCE_BINARIES_URL}, then run the command again.`,
    });
  }

  if (statSync(archivePath).size > MAX_BUNDLE_BYTES) {
    throw new CommandFailedError('The SonarQube plugin bundle is larger than expected.');
  }
  const archive = readFileSync(archivePath);
  const armoredSignature = readFileSync(ascPath, 'utf-8');
  if (armoredSignature.trim() !== pinned.signature.trim()) {
    throw new CommandFailedError(
      'The SonarQube plugin signature does not match the signature pinned in this CLI.',
    );
  }
  try {
    await verifyPgpSignature(archive, armoredSignature, pinned.publicKey);
  } catch {
    throw new CommandFailedError('The SonarQube plugin bundle failed signature verification.');
  }

  let entries: TarTreeEntry[];
  try {
    entries = readTarGzTree(archive, {
      maxArchiveBytes: MAX_ARCHIVE_BYTES,
      maxEntries: MAX_ARCHIVE_ENTRIES,
    });
  } catch (error) {
    throw new CommandFailedError(
      `The SonarQube plugin bundle was rejected: ${error instanceof Error ? error.message : 'unreadable archive.'}`,
    );
  }
  assertManifestMatches(entries, pinned.version);
  return entries;
}

/** The archive's root manifest must name this plugin at the pinned release version. */
function assertManifestMatches(entries: TarTreeEntry[], version: string): void {
  const manifest = entries.find((entry) => entry.path === PLUGIN_MANIFEST && entry.type === 'file');
  let parsed: unknown;
  try {
    parsed = manifest ? JSON.parse(manifest.data.toString('utf-8')) : undefined;
  } catch {
    parsed = undefined;
  }
  const expectedVersion = RELEASE_VERSION.exec(version)?.[1];
  const matches =
    parsed &&
    typeof parsed === 'object' &&
    'name' in parsed &&
    'version' in parsed &&
    parsed.name === AGENT_PLUGIN_NAME &&
    parsed.version === expectedVersion;
  if (!matches) {
    throw new CommandFailedError(
      `The SonarQube plugin bundle does not contain the expected ${AGENT_PLUGIN_NAME} ${expectedVersion} manifest.`,
    );
  }
}

function writeTree(destinationRoot: string, entries: TarTreeEntry[]): void {
  const base = resolve(destinationRoot);
  mkdirSync(base, { recursive: true });
  for (const entry of entries) {
    const destination = resolve(base, ...entry.path.split('/'));
    // readTarTree already rejects escaping paths; re-check at the write boundary.
    if (!destination.startsWith(base + sep)) {
      throw new CommandFailedError('The SonarQube plugin bundle contains an unsafe path.');
    }
    if (entry.type === 'directory') {
      mkdirSync(destination, { recursive: true });
    } else {
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, entry.data, { flag: 'wx' });
    }
  }
}

function writeMarketplace(root: string, version: string): void {
  const marketplace = {
    name: AGENT_PLUGINS_MARKETPLACE_NAME,
    owner: { name: 'Sonar' },
    metadata: { description: 'SonarQube plugin managed by the SonarQube CLI' },
    plugins: [
      {
        name: AGENT_PLUGIN_NAME,
        source: `./${AGENT_PLUGIN_NAME}`,
        version: RELEASE_VERSION.exec(version)?.[1],
        description:
          'SonarQube skills, managed by the SonarQube CLI. Update them with sonar update.',
      },
    ],
  };
  const path = join(root, MARKETPLACE_FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(marketplace, null, 2)}\n`);
}

/** Swap the staged root into place, restoring the previous copy if the swap fails. */
function publish(stagedRoot: string, root: string): void {
  if (!lstatSync(root, { throwIfNoEntry: false })) {
    renameSync(stagedRoot, root);
    return;
  }
  const previous = join(dirname(root), `.agent-plugins-previous-${randomUUID()}`);
  renameSync(root, previous);
  try {
    renameSync(stagedRoot, root);
  } catch (error) {
    renameSync(previous, root);
    throw error;
  }
  rmSync(previous, { recursive: true, force: true });
}

function assertNotLinked(root: string): void {
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new CommandFailedError(
      `${root} is not a directory. Remove it, then run the command again.`,
    );
  }
}

function isIntact(root: string, version: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, BUNDLE_MARKER), 'utf-8'));
    if (!parsed || typeof parsed !== 'object' || !('version' in parsed) || !('digest' in parsed)) {
      return false;
    }
    return (
      parsed.version === version &&
      lstatSync(join(root, MARKETPLACE_FILE), { throwIfNoEntry: false })?.isFile() === true &&
      treeDigest(join(root, AGENT_PLUGIN_NAME)) === parsed.digest
    );
  } catch {
    return false;
  }
}

/**
 * Digest over every regular file, except an optional top-level file such as an ownership marker;
 * undefined when the tree is missing or holds anything else.
 */
export function treeDigest(root: string, excludeTopLevel?: string): string | undefined {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const files: string[] = [];
  const walk = (relative: string): boolean => {
    for (const name of readdirSync(join(root, relative))) {
      const child = relative ? `${relative}/${name}` : name;
      const stat = lstatSync(join(root, child));
      if (stat.isDirectory()) {
        if (!walk(child)) return false;
      } else if (stat.isFile()) {
        if (child !== excludeTopLevel) files.push(child);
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
