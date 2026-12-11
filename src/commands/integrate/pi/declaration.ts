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

import { basename, dirname, join } from 'node:path';

import type {
  IntegrationContext,
  IntegrationDeclaration,
  ResourceDeclaration,
  SubfeatureDeclaration,
} from '@/core/framework/features';
import { wholeFile } from '@/core/framework/features';
import { resolvePiConfigDir } from '@/core/host/environment/agent-config-dir.ts';

import { createAgentPluginFeature } from '../_common/features/agent-plugin-feature.ts';
import { createContextAugmentationExtensionSubfeature } from '../_common/features/context-augmentation-feature.ts';
import { createMcpServerFeature } from '../_common/features/mcp-server-feature.ts';
import { createSecretsDetectionFeature } from '../_common/features/secrets-detection-feature.ts';
import { SQAA_HOOK_FEATURE_ID } from '../_common/features/sqaa-instructions-feature.ts';
import type { IntegrateAgentOptions } from '../_common/types.ts';
import { createVortexFeature } from '../_common/vortex.ts';
import { PI_CAG_EXTENSION_CONTENT } from './cag-extension-content.ts';
import {
  PI_EXTENSION_MANAGED_MARKER,
  PI_SECRETS_EXTENSION_CONTENT,
} from './secrets-extension-content.ts';
import { PI_SQAA_EXTENSION_CONTENT } from './sqaa-extension-content.ts';

const PI_PROJECT_CONFIG_DIR = '.pi';
export function piConfigDir(context: IntegrationContext): string {
  if (context.scope !== 'global') return join(context.targetRoot, PI_PROJECT_CONFIG_DIR);
  const recorded = context.executionMode === 'update' ? context.attrs?.piConfigDir : undefined;
  if (typeof recorded === 'string' && recorded.trim().length > 0) return recorded;
  if (context.executionMode === 'update') {
    const mcp = context.recordedResources?.find(
      (resource) => resource.path && basename(resource.path) === MCP_CONFIG_FILE,
    )?.path;
    if (mcp) return dirname(mcp);
    const extension = context.recordedResources?.find(
      (resource) => resource.path && basename(dirname(resource.path)) === EXTENSIONS_DIR,
    )?.path;
    if (extension) return dirname(dirname(extension));
  }
  return resolvePiConfigDir(context.targetRoot);
}
const EXTENSIONS_DIR = 'extensions';
const SECRETS_EXTENSION_FILE = 'sonar-secrets.ts';
const SQAA_EXTENSION_FILE = 'sonar-sqaa.ts';
const CAG_EXTENSION_FILE = 'sonar-cag.ts';
const MCP_CONFIG_FILE = 'mcp.json';

export const PI_INTEGRATION_ID = 'pi';
const PI_DISPLAY_NAME = 'Pi';

function resolveExtensionFilePath(context: IntegrationContext, fileName: string): string {
  return join(piConfigDir(context), EXTENSIONS_DIR, fileName);
}

export function resolvePiSecretsExtensionPath(context: IntegrationContext): string {
  return resolveExtensionFilePath(context, SECRETS_EXTENSION_FILE);
}

export function resolvePiSqaaExtensionPath(context: IntegrationContext): string {
  return resolveExtensionFilePath(context, SQAA_EXTENSION_FILE);
}

export function resolvePiCagExtensionPath(context: IntegrationContext): string {
  return resolveExtensionFilePath(context, CAG_EXTENSION_FILE);
}

export function resolvePiMcpConfigPath(context: IntegrationContext): string {
  return join(piConfigDir(context), MCP_CONFIG_FILE);
}

function createSqaaExtensionSubfeature(): SubfeatureDeclaration<IntegrateAgentOptions> {
  return {
    id: SQAA_HOOK_FEATURE_ID,
    displayName: 'Vortex analysis hook',
    required: true,
    resources: [
      wholeFile({
        id: 'pi-sqaa-extension',
        displayName: 'Pi Vortex analysis extension',
        targetPath: resolvePiSqaaExtensionPath,
        content: PI_SQAA_EXTENSION_CONTENT,
        managedMarker: PI_EXTENSION_MANAGED_MARKER,
      }),
    ],
  };
}

function createCagExtensionSubfeature(): SubfeatureDeclaration<IntegrateAgentOptions> {
  return createContextAugmentationExtensionSubfeature<IntegrateAgentOptions>(
    wholeFile({
      id: 'pi-cag-extension',
      displayName: 'Pi Vortex Context extension',
      targetPath: resolvePiCagExtensionPath,
      content: PI_CAG_EXTENSION_CONTENT,
      managedMarker: PI_EXTENSION_MANAGED_MARKER,
    }),
  );
}

export const piIntegration: IntegrationDeclaration<IntegrateAgentOptions> = {
  id: PI_INTEGRATION_ID,
  displayName: PI_DISPLAY_NAME,
  features: [
    createSecretsDetectionFeature<IntegrateAgentOptions>({
      resources: createPiSecretsDetectionResources(),
    }),
    createVortexFeature<IntegrateAgentOptions>([
      createSqaaExtensionSubfeature(),
      createCagExtensionSubfeature(),
    ]),
    createMcpServerFeature<IntegrateAgentOptions>({ resolveConfigPath: resolvePiMcpConfigPath }),
    createAgentPluginFeature(PI_INTEGRATION_ID),
  ],
};

function createPiSecretsDetectionResources(): ResourceDeclaration[] {
  return [
    wholeFile({
      id: 'pi-secrets-extension',
      displayName: 'Pi secrets scanning extension',
      targetPath: resolvePiSecretsExtensionPath,
      content: PI_SECRETS_EXTENSION_CONTENT,
      managedMarker: PI_EXTENSION_MANAGED_MARKER,
    }),
  ];
}
