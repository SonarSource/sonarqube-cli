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

/**
 * Build-time script: download and verify .asc signature files for all
 * external binaries at the pinned version, then embed them
 * into src/core/host/install/signatures.ts so they compile into the binary.
 *
 * Run after bumping the version in package.json#externalBinaries:
 *   bun run fetch:signatures
 *
 * The .asc files are public on binaries.sonarsource.com. Each one is validated
 * to be a well-formed OpenPGP signature issued by the trusted SonarSource key
 * before being written to signatures.ts.
 *
 * Full binary+signature verification happens at runtime during `sonar install *`.
 */

import { readFileSync, writeFileSync } from 'node:fs';

import * as openpgp from 'openpgp';

import { SONARSOURCE_BINARIES_URL } from '@/core/config-constants.ts';
import {
  formatArtifactPlatformKey,
  type PlatformNamingScheme,
} from '@/core/host/install/install-types.ts';
import { SONARSOURCE_PUBLIC_KEY } from '@/core/host/install/signatures.ts';
import type { DependencyExtension } from '@/core/host/install/sonarsource-releases.ts';

interface Platform {
  os: string;
  arch: string;
  extension: DependencyExtension;
}

type ArchiveFormat = 'tar.gz';

interface ExternalBinary {
  version: string;
  binaryPath: string;
  platforms: Platform[];
  /** Changes the URL layout only (see `buildAscUrl`); extension still comes from the platform. */
  archive?: ArchiveFormat;
  /**
   * Optional platform naming override. When set to `'x64'`, `x86-64` is rewritten
   * to `x64` in the URL and generated platform keys.
   */
  platformNaming?: PlatformNamingScheme;
}

interface PinnedArchive {
  version: string;
  binaryPath: string;
  artifactId: string;
}

interface SignatureResult {
  platform: string;
  armoredSignature: string;
}

const SIGNATURES_TS_PATH = new URL('../src/core/host/install/signatures.ts', import.meta.url);
const PACKAGE_JSON_PATH = new URL('../package.json', import.meta.url);
const HTTP_STATUS_FORBIDDEN = 403;
const HTTP_STATUS_NOT_FOUND = 404;

async function fetchSignatures(): Promise<void> {
  const verificationKey = await openpgp.readKey({ armoredKey: SONARSOURCE_PUBLIC_KEY });

  const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf-8')) as {
    externalBinaries: Record<string, ExternalBinary>;
    agentPlugins?: PinnedArchive;
  };
  if (pkg.agentPlugins) {
    await fetchAgentPluginsSignature(pkg.agentPlugins, verificationKey);
  }
  for (const [binaryName, externalBinary] of Object.entries(pkg.externalBinaries)) {
    const { version, platforms } = externalBinary;
    console.log(`Fetching signatures for ${binaryName} v${version}\n`);

    const results = await Promise.all(
      platforms.map((platform) =>
        fetchAndVerifySignature(platform, externalBinary, verificationKey),
      ),
    );

    const signatures: Record<string, string> = {};
    for (const result of results) {
      if (result) {
        signatures[result.platform] = result.armoredSignature;
      }
    }

    const extensions: Record<string, DependencyExtension> = {};
    for (const platform of platforms) {
      extensions[urlPlatformKey(platform, externalBinary)] = platform.extension;
    }

    patchSignaturesTs(
      binaryName,
      version,
      signatures,
      extensions,
      externalBinary.platformNaming,
      SIGNATURES_TS_PATH,
    );
    console.log('');
  }
}

/** The platform-independent agent plugin bundle: one archive and one signature. */
async function fetchAgentPluginsSignature(
  archive: PinnedArchive,
  verificationKey: openpgp.Key,
): Promise<void> {
  const { version, binaryPath, artifactId } = archive;
  let signature = '';
  if (version) {
    console.log(`Fetching signature for ${artifactId} v${version}\n`);
    const ascUrl = `${SONARSOURCE_BINARIES_URL}/${binaryPath}/${artifactId}-${version}.tar.gz.asc`;
    signature = (await fetchTrustedSignature(ascUrl, artifactId, verificationKey)) ?? '';
  } else {
    console.log(`No ${artifactId} version pinned; clearing its signature\n`);
  }

  let content = readFileSync(SIGNATURES_TS_PATH, 'utf-8');
  content = content.replace(
    /^export const SONARQUBE_AGENT_PLUGINS_VERSION = '.*';$/m,
    `export const SONARQUBE_AGENT_PLUGINS_VERSION = '${version}';`,
  );
  content = content.replace(
    /^export const SONARQUBE_AGENT_PLUGINS_SIGNATURE = `[^`]*`;$/m,
    `export const SONARQUBE_AGENT_PLUGINS_SIGNATURE = \`${signature.trim()}\`;`,
  );
  writeFileSync(SIGNATURES_TS_PATH, content, 'utf-8');
  console.log(`Patched ${SIGNATURES_TS_PATH.toString()}\n`);
}

function patchSignaturesTs(
  binaryName: string,
  version: string,
  signatures: Record<string, string>,
  extensions: Record<string, DependencyExtension>,
  platformNaming: PlatformNamingScheme | undefined,
  outputPath: URL,
): void {
  const PREFIX = binaryName.toUpperCase().replaceAll('-', '_');
  let content = readFileSync(outputPath, 'utf-8');

  content = content.replace(
    new RegExp(`^export const ${PREFIX}_VERSION = '.*';$`, 'm'),
    `export const ${PREFIX}_VERSION = '${version}';`,
  );

  const platformNamingValue = platformNaming ? `'${platformNaming}'` : 'undefined';
  content = content.replace(
    new RegExp(`^export const ${PREFIX}_PLATFORM_NAMING[^=]*=.*;$`, 'm'),
    `export const ${PREFIX}_PLATFORM_NAMING: PlatformNamingScheme | undefined = ${platformNamingValue};`,
  );

  const sigEntries = Object.entries(signatures)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([platform, sig]) => `  '${platform}': \`${sig.trim()}\`,`);
  content = content.replace(
    new RegExp(String.raw`^export const ${PREFIX}_SIGNATURES[^=]+=\s*\{[^}]*\};$`, 'ms'),
    `export const ${PREFIX}_SIGNATURES: Record<string, string> = {\n${sigEntries.join('\n')}\n};`,
  );

  const extEntries = Object.entries(extensions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([platform, ext]) => `  '${platform}': '${ext}',`);
  content = content.replace(
    new RegExp(String.raw`^export const ${PREFIX}_EXTENSIONS[^=]+=\s*\{[^}]*\};$`, 'ms'),
    `export const ${PREFIX}_EXTENSIONS: Record<string, DependencyExtension> = {\n${extEntries.join('\n')}\n};`,
  );

  writeFileSync(outputPath, content, 'utf-8');
  console.log(`Patched ${outputPath.toString()}`);
}

function urlPlatformKey(platform: Platform, binary: ExternalBinary): string {
  return formatArtifactPlatformKey(platform, binary.platformNaming);
}

function buildAscUrl(platform: Platform, binary: ExternalBinary): string {
  const platKey = urlPlatformKey(platform, binary);
  const binaryName = binary.binaryPath.split('/').at(-1);
  if (binary.archive === 'tar.gz') {
    // e.g. Distribution/sonar-context-augmentation-linux-x64/sonar-context-augmentation-linux-x64-0.10.0.1024.tar.gz.asc
    return `${SONARSOURCE_BINARIES_URL}/${binary.binaryPath}-${platKey}/${binaryName}-${platKey}-${binary.version}.${platform.extension}.asc`;
  }
  // e.g. CommercialDistribution/sonar-secrets/sonar-secrets-2.54.0.13918-linux-arm64.bin.asc
  //      CommercialDistribution/sonar-secrets/sonar-secrets-2.41.0.10709-macos-arm64.exe.asc
  return `${SONARSOURCE_BINARIES_URL}/${binary.binaryPath}/${binaryName}-${binary.version}-${platKey}.${platform.extension}.asc`;
}

/** Returns { platform, armoredSignature } if distributed, null if skipped. */
async function fetchAndVerifySignature(
  platform: Platform,
  binary: ExternalBinary,
  verificationKey: openpgp.Key,
): Promise<SignatureResult | null> {
  const displayPlatformKey = `${platform.os}-${platform.arch}`;
  // The map key must match the URL platform so runtime lookups in signatures.ts
  // resolve correctly when a binary maps `x86-64 → x64`.
  const mapPlatformKey = urlPlatformKey(platform, binary);
  const armoredSignature = await fetchTrustedSignature(
    buildAscUrl(platform, binary),
    displayPlatformKey,
    verificationKey,
  );
  return armoredSignature ? { platform: mapPlatformKey, armoredSignature } : null;
}

/** Download a detached signature, or null when it is not published, and check its issuer. */
async function fetchTrustedSignature(
  ascUrl: string,
  label: string,
  verificationKey: openpgp.Key,
): Promise<string | null> {
  console.log(`  ${label} … `);

  const ascResponse = await fetch(ascUrl);
  if (!ascResponse.ok) {
    if (
      ascResponse.status === HTTP_STATUS_NOT_FOUND ||
      ascResponse.status === HTTP_STATUS_FORBIDDEN
    ) {
      console.log(`Skipped: ${ascResponse.status}`);
      return null;
    }
    throw new Error(
      `${label}: ASC download failed: ${ascResponse.status} ${ascResponse.statusText}`,
    );
  }
  const armoredSignature = await ascResponse.text();

  // Validate the .asc is a well-formed OpenPGP signature issued by the trusted key.
  // Full verification of the downloaded artifact happens at runtime.
  const signature = await openpgp.readSignature({ armoredSignature });
  const trustedKeyIDs = new Set([
    verificationKey.getKeyID().toHex(),
    ...verificationKey.getSubkeys().map((sub) => sub.getKeyID().toHex()),
  ]);
  const signatureKeyIDs = signature.packets.map((p) => p.issuerKeyID.toHex());
  if (!signatureKeyIDs.some((id) => trustedKeyIDs.has(id))) {
    throw new Error(
      `${label}: signature not issued by the trusted SonarSource key ` +
        `(got key IDs: ${signatureKeyIDs.join(', ')})`,
    );
  }
  return armoredSignature;
}

try {
  await fetchSignatures();
} catch (err) {
  console.error(`\nFailed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
