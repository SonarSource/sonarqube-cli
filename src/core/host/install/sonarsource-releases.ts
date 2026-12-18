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

// SonarSource binaries client for downloading distributed CLI binariy dependencies

import { readFileSync } from 'node:fs';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import { fetchAnonymous } from '@/core/server/fetch.ts';

import { version as VERSION } from '../../../../package.json';
import {
  SONAR_CONTEXT_AUGMENTATION_DIST_PREFIX,
  SONARSOURCE_BINARIES_URL,
} from '../../config-constants.ts';
import logger from '../../observability/logger.ts';
import {
  buildCagPlatformSuffix,
  formatArtifactPlatformKey,
  type PlatformInfo,
} from './install-types.ts';

const DOWNLOAD_TIMEOUT_MS = 60000;
const DOWNLOAD_NETWORK_HINT = 'Check network access and proxy settings, then try again.';

/** CDN filename extension for a dependency binary's pinned version on a given platform. */
export type DependencyExtension = 'bin' | 'exe' | 'tar.gz';

/**
 * Build the CDN filename for dependency binaries installed via `buildDownloadUrl`
 * (e.g. sonar-secrets, sca-scanner-cli, sonar-container-scanner). The extension is
 * not a constant across binaries.sonarsource.com: some binaries/versions publish
 * `.exe` on every platform, others follow the CLI's own convention (`.bin` on
 * Linux/macOS, `.exe` on Windows only). `BinarySpec.extensions` records which, per platform.
 */
export function buildDownloadFilename(
  binaryName: string,
  version: string,
  platformKey: string,
  extension: DependencyExtension,
): string {
  return `${binaryName}-${version}-${platformKey}.${extension}`;
}

export function buildArtifactDownloadUrl(distPrefix: string, filename: string): string {
  return `${SONARSOURCE_BINARIES_URL}/${distPrefix}/${filename}`;
}

/**
 * Build the full download URL for a specific binary, version, and platform.
 * `distPrefix` is the path under SONARSOURCE_BINARIES_URL (e.g.
 * `CommercialDistribution/sonar-secrets`).
 */
export function buildDownloadUrl(
  binaryName: string,
  version: string,
  distPrefix: string,
  platformInfo: PlatformInfo,
  extension: DependencyExtension,
): string {
  const filename = buildDownloadFilename(
    binaryName,
    version,
    formatArtifactPlatformKey(platformInfo),
    extension,
  );
  return buildArtifactDownloadUrl(distPrefix, filename);
}

/**
 * Build the download URL for a sonar-context-augmentation .tar.gz archive.
 *
 * Path scheme differs from buildDownloadUrl: the platform appears in both the
 * directory segment and the filename, and the order is `<name>-<plat>-<ver>`
 * (instead of `<name>-<ver>-<plat>`).
 *
 * Example:
 *   https://binaries.sonarsource.com/Distribution/sonar-context-augmentation-linux-x64/sonar-context-augmentation-linux-x64-0.10.0.1024.tar.gz
 */
export function buildCagDownloadUrl(version: string, platform: PlatformInfo): string {
  const platSuffix = buildCagPlatformSuffix(platform);
  const filename = `sonar-context-augmentation-${platSuffix}-${version}.tar.gz`;
  return `${SONARSOURCE_BINARIES_URL}/${SONAR_CONTEXT_AUGMENTATION_DIST_PREFIX}-${platSuffix}/${filename}`;
}

/**
 * Download binary from URL to destination path.
 * The destination filename determines the local name — no .exe on Linux/macOS.
 */
export async function downloadBinary(url: string, destinationPath: string): Promise<void> {
  logger.debug(`Downloading binary from: ${url}`);

  let response: Response;
  try {
    response = await fetchAnonymous(url, {
      headers: { 'User-Agent': `sonarqube-cli/${VERSION}` },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (e) {
    throw new CommandFailedError(`Download failed: ${(e as Error).message}`, {
      cause: e,
      remediationHint: DOWNLOAD_NETWORK_HINT,
    });
  }

  if (!response.ok) {
    throw new CommandFailedError(`Download failed: ${response.status} ${response.statusText}`, {
      remediationHint: DOWNLOAD_NETWORK_HINT,
    });
  }

  let buffer: ArrayBuffer;
  try {
    buffer = await response.arrayBuffer();
  } catch (e) {
    throw new CommandFailedError(`Download failed: ${(e as Error).message}`, {
      cause: e,
      remediationHint: DOWNLOAD_NETWORK_HINT,
    });
  }
  const fs = await import('node:fs/promises');
  await fs.writeFile(destinationPath, Buffer.from(buffer));
}

/**
 * Verify a binary buffer against a detached armored PGP signature and public key.
 * Throws if the signature is invalid or was not made by the given key.
 */
export async function verifyPgpSignature(
  binary: Buffer,
  armoredSignature: string,
  armoredPublicKey: string,
): Promise<void> {
  const { readKey, readSignature, createMessage, verify } = await import('openpgp');

  const verificationKey = await readKey({ armoredKey: armoredPublicKey });
  const signature = await readSignature({ armoredSignature });
  const message = await createMessage({ binary });

  const verificationResult = await verify({
    message,
    verificationKeys: [verificationKey],
    signature,
  });

  const sig = verificationResult.signatures[0];
  try {
    await sig.verified;
  } catch (e) {
    throw new CommandFailedError(`Binary signature verification failed: ${(e as Error).message}`, {
      cause: e,
    });
  }
}

/**
 * Verify the PGP signature of a downloaded binary.
 *
 * Looks up the per-platform .asc signature from the provided signatures map,
 * then verifies the binary against it using the provided public key.
 * Throws if the platform signature is missing or does not match the binary.
 */
export async function verifyBinarySignature(
  binaryName: string,
  binaryPath: string,
  platformKey: string,
  signatures: Record<string, string>,
  armoredPublicKey: string,
): Promise<void> {
  const armoredSignature = signatures[platformKey];
  if (!armoredSignature) {
    throw new CommandFailedError(`${binaryName} is not available for platform '${platformKey}'.`);
  }

  const binary = readFileSync(binaryPath);
  await verifyPgpSignature(binary, armoredSignature, armoredPublicKey);
}
