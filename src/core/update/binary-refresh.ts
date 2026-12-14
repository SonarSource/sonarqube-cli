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

// Binary version refresh for already-installed SonarSource tools, consumed by
// the post-update mechanism that runs automatically after CLI upgrades.

import { installContextAugmentationBinary } from '@/core/host/install/context-augmentation.ts';
import {
  CONTEXT_AUGMENTATION_BINARY_NAME,
  SCA_SCANNER_BINARY_NAME,
  SECRETS_BINARY_NAME,
} from '@/core/host/install/install-types.ts';
import { installScaScannerBinary } from '@/core/host/install/sca-scanner.ts';
import { installSecretsBinary } from '@/core/host/install/secrets.ts';
import type { Console } from '@/core/ui/console.ts';

import logger from '../observability/logger.ts';
import type { CliState } from '../state/state.ts';
import { loadState } from '../state/state-repository.ts';

/**
 * Update the sonar-secrets binary if it is already installed but targets a different version
 * than the one bundled with this CLI release.
 */
export async function updateSecretsBinaryIfNeeded(console: Console): Promise<void> {
  const state = loadState();

  if (!hasBinaryInState(state, SECRETS_BINARY_NAME)) {
    logger.debug('sonar-secrets not installed, skipping binary update');
    return;
  }

  await installSecretsBinary(console);
}

/**
 * Update the sca-scanner-cli binary if it is already installed but targets a different version
 * than the one bundled with this CLI release.
 */
export async function updateScaScannerBinaryIfNeeded(console: Console): Promise<void> {
  const state = loadState();

  if (!hasBinaryInState(state, SCA_SCANNER_BINARY_NAME)) {
    logger.debug('sca-scanner-cli not installed, skipping binary update');
    return;
  }

  await installScaScannerBinary(console);
}

/**
 * Update the sonar-context-augmentation binary if it is already installed but targets a different
 * version than the one bundled with this CLI release. Running daemons of an older version restart
 * themselves on version mismatch, so they don't need to be stopped here.
 */
export async function updateContextAugmentationBinaryIfNeeded(console: Console): Promise<void> {
  const state = loadState();

  if (!hasBinaryInState(state, CONTEXT_AUGMENTATION_BINARY_NAME)) {
    logger.debug('sonar-context-augmentation not installed, skipping binary update');
    return;
  }

  await installContextAugmentationBinary(console);
}

function hasBinaryInState(state: CliState, binaryName: string): boolean {
  return state.dependencies.installed.some((dependency) => dependency.id === binaryName);
}
