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

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import { BIN_DIR } from '@/core/config-constants.ts';
import { detectPlatform } from '@/core/host/environment/platform-detector.ts';
import {
  buildCagPlatformSuffix,
  CONTEXT_AUGMENTATION_BINARY_NAME,
  type PlatformInfo,
} from '@/core/host/install/install-types.ts';
import {
  SONAR_CONTEXT_AUGMENTATION_SIGNATURES,
  SONAR_CONTEXT_AUGMENTATION_VERSION,
  SONARSOURCE_PUBLIC_KEY,
} from '@/core/host/install/signatures.ts';
import {
  buildCagDownloadUrl,
  downloadBinary,
  verifyPgpSignature,
} from '@/core/host/install/sonarsource-releases.ts';
import { extractFileFromTarGz } from '@/core/io/tar.ts';
import { recordInstalledDependency } from '@/core/state/state-manager.ts';
import type { Console, OutputChannel } from '@/core/ui/console.ts';

import { cleanupStagingDirectory, publishBinary } from './binary.ts';
import {
  cleanupOldVersionBinaries,
  ensureBinDirectory,
  makeExecutable,
  verifyInstallation,
} from './install-utils.ts';

export interface ContextAugmentationInstallOptions {
  console: Console;
  force?: boolean;
  binDir?: string;
  channel?: OutputChannel;
}

export interface ContextAugmentationInstallResult {
  binaryPath: string;
  freshlyInstalled: boolean;
}

/**
 * Build the local cached binary filename, e.g.
 *   sonar-context-augmentation-0.10.0.1024-macos-arm64
 *   sonar-context-augmentation-0.10.0.1024-windows-x64.exe
 */
export function buildLocalCagBinaryName(platform: PlatformInfo): string {
  const platSuffix = buildCagPlatformSuffix(platform);
  return `${CONTEXT_AUGMENTATION_BINARY_NAME}-${SONAR_CONTEXT_AUGMENTATION_VERSION}-${platSuffix}${platform.extension}`;
}

/**
 * Install sonar-context-augmentation when not already present. Returns the
 * binary path. Progress goes to stderr because this can run implicitly (e.g. post-update before
 * any command), and stdout must stay clean for the command's own output.
 */
export async function installContextAugmentationBinary(console: Console): Promise<string> {
  const { binaryPath } = await resolveContextAugmentationBinary({ console, channel: 'stderr' });
  return binaryPath;
}

/**
 * Returns the path to the installed sonar-context-augmentation binary, or null
 * if it is not present on disk. Never downloads.
 */
export function resolveContextAugmentationBinaryPath(): string | null {
  const binaryPath = join(BIN_DIR, buildLocalCagBinaryName(detectPlatform()));
  return existsSync(binaryPath) ? binaryPath : null;
}

/**
 * Lower-level installer that supports forcing a re-download or installing into
 * a custom directory. Distinct from installBinary (binary.ts) because CAG ships
 * .tar.gz archives requiring a separate detached signature and tar extraction.
 */
export async function resolveContextAugmentationBinary(
  options: ContextAugmentationInstallOptions,
): Promise<ContextAugmentationInstallResult> {
  const platform = detectPlatform();
  const resolvedBinDir = ensureBinDirectory(options.binDir);
  const localName = buildLocalCagBinaryName(platform);
  const binaryPath = join(resolvedBinDir, localName);

  if (!options.force && existsSync(binaryPath)) {
    return { binaryPath, freshlyInstalled: false };
  }

  const { console, channel } = options;
  console.text(
    `     Installing sonar-context-augmentation ${SONAR_CONTEXT_AUGMENTATION_VERSION}`,
    undefined,
    channel,
  );
  console.text(`     Platform: ${platform.os}-${platform.arch}`, undefined, channel);

  const stagingDir = mkdtempSync(join(resolvedBinDir, '.install-'));
  const stagedPath = join(stagingDir, localName);
  const archivePath = `${stagedPath}.tar.gz`;
  const ascPath = `${archivePath}.asc`;
  const archiveUrl = buildCagDownloadUrl(SONAR_CONTEXT_AUGMENTATION_VERSION, platform);
  const ascUrl = `${archiveUrl}.asc`;

  let published: boolean;
  try {
    await console.withSpinner(
      `Downloading sonar-context-augmentation ${SONAR_CONTEXT_AUGMENTATION_VERSION}`,
      async () => {
        // Wait for both writers before removing their staging directory on failure.
        const downloads = await Promise.allSettled([
          downloadBinary(archiveUrl, archivePath),
          downloadBinary(ascUrl, ascPath),
        ]);
        for (const download of downloads) {
          if (download.status === 'rejected') throw download.reason;
        }
      },
      channel,
    );

    const archiveBytes = readFileSync(archivePath);
    const armoredSignature = readFileSync(ascPath, 'utf-8');
    await console.withSpinner(
      'Verifying signature',
      () => verifySignatureForPlatform(archiveBytes, armoredSignature, platform),
      channel,
    );
    extractCagBinary(archiveBytes, stagedPath, platform);
    if (platform.os !== 'windows') {
      await makeExecutable(stagedPath);
    }
    await console.withSpinner(
      'Verifying installation',
      () => verifyInstallation(stagedPath),
      channel,
    );
    published = publishBinary(stagedPath, binaryPath, options.force ?? false);
  } finally {
    cleanupStagingDirectory(stagingDir);
  }
  if (!published) {
    return { binaryPath, freshlyInstalled: false };
  }

  recordInstalledDependency(
    CONTEXT_AUGMENTATION_BINARY_NAME,
    SONAR_CONTEXT_AUGMENTATION_VERSION,
    binaryPath,
    console,
  );
  cleanupOldVersionBinaries(resolvedBinDir, CONTEXT_AUGMENTATION_BINARY_NAME, localName);

  return { binaryPath, freshlyInstalled: true };
}

async function verifySignatureForPlatform(
  archiveBytes: Buffer,
  armoredSignature: string,
  platform: PlatformInfo,
): Promise<void> {
  const platSuffix = buildCagPlatformSuffix(platform);
  const expected = SONAR_CONTEXT_AUGMENTATION_SIGNATURES[platSuffix];
  if (!expected) {
    throw new CommandFailedError(
      `No pinned signature available for sonar-context-augmentation on ${platSuffix}.`,
      {
        remediationHint: `Refresh signatures with \`bun run fetch:signatures\` or check the release was published for this platform.`,
      },
    );
  }
  if (expected !== armoredSignature.trim()) {
    throw new CommandFailedError(
      `Signature mismatch for sonar-context-augmentation on ${platSuffix}: ` +
        `the downloaded .asc does not match the pinned signature.`,
    );
  }
  await verifyPgpSignature(archiveBytes, armoredSignature, SONARSOURCE_PUBLIC_KEY);
}

function extractCagBinary(archiveBytes: Buffer, destPath: string, platform: PlatformInfo): void {
  const expectedBasename = `${CONTEXT_AUGMENTATION_BINARY_NAME}${platform.extension}`;
  const bytes = extractFileFromTarGz(archiveBytes, expectedBasename);
  if (!bytes) {
    throw new CommandFailedError(
      `Failed to find ${expectedBasename} inside the sonar-context-augmentation archive.`,
    );
  }
  writeFileSync(destPath, bytes);
}
