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
import {
  resolveOpenCodeConfigDir,
  resolveOpenCodeMcpFile,
} from '@/core/host/environment/agent-config-dir.ts';

import {
  createAgentPluginFeature,
  isAgentPluginRecorded,
} from '../_common/features/agent-plugin-feature.ts';
import { createContextAugmentationSkillSubfeature } from '../_common/features/context-augmentation-feature.ts';
import {
  createMcpServerFeature,
  MCP_CONFIG_RESOURCE_ID,
} from '../_common/features/mcp-server-feature.ts';
import { createSecretsDetectionFeature } from '../_common/features/secrets-detection-feature.ts';
import {
  createSqaaInstructionsRemover,
  SQAA_HOOK_FEATURE_ID,
  SQAA_INSTRUCTIONS_SUBFEATURE_ID,
} from '../_common/features/sqaa-instructions-feature.ts';
import type { IntegrateAgentOptions } from '../_common/types.ts';
import { createVortexFeature } from '../_common/vortex.ts';
import {
  OPENCODE_PLUGIN_MANAGED_MARKER,
  OPENCODE_SECRETS_PLUGIN_CONTENT,
} from './secrets-plugin-content.ts';
import { OPENCODE_SQAA_PLUGIN_CONTENT } from './sqaa-plugin-content.ts';

const OPENCODE_PROJECT_CONFIG_DIR = '.opencode';
const PLUGINS_DIR = 'plugins';
const SKILLS_DIR = 'skills';
const CAG_SKILL_NAME = 'sonar-context-augmentation';
const SECRETS_PLUGIN_FILE = 'sonar-secrets.ts';
const SQAA_PLUGIN_FILE = 'sonar-sqaa.ts';
const AGENTS_MD_FILE = 'AGENTS.md';
const CONFIG_FILE = 'opencode.json';

export const OPENCODE_INTEGRATION_ID = 'opencode';
const OPENCODE_DISPLAY_NAME = 'OpenCode';

export interface OpenCodeIntegrationOptions extends IntegrateAgentOptions {
  pluginInstallerAvailable?: boolean;
}

export function openCodeConfigDir(context: IntegrationContext): string {
  if (context.scope !== 'global') return join(context.targetRoot, OPENCODE_PROJECT_CONFIG_DIR);
  const recorded =
    context.executionMode === 'update' ? context.attrs?.openCodeConfigDir : undefined;
  if (typeof recorded === 'string' && recorded.trim().length > 0) return recorded;
  if (context.executionMode === 'update') {
    const plugin = context.recordedResources?.find(
      (resource) => resource.path && basename(dirname(resource.path)) === PLUGINS_DIR,
    )?.path;
    if (plugin) return dirname(dirname(plugin));
    const skill = context.recordedResources?.find(
      (resource) =>
        resource.path &&
        basename(resource.path) === 'SKILL.md' &&
        basename(dirname(dirname(resource.path))) === SKILLS_DIR,
    )?.path;
    if (skill) return dirname(dirname(dirname(skill)));
    const config = context.recordedResources?.find(
      (resource) => resource.path && basename(resource.path) === CONFIG_FILE,
    )?.path;
    if (config) return dirname(config);
  }
  return resolveOpenCodeConfigDir(context.targetRoot);
}

function resolvePluginFilePath(context: IntegrationContext, fileName: string): string {
  return join(openCodeConfigDir(context), PLUGINS_DIR, fileName);
}

export function resolveOpenCodeSecretsPluginPath(context: IntegrationContext): string {
  return resolvePluginFilePath(context, SECRETS_PLUGIN_FILE);
}

export function resolveOpenCodeSqaaPluginPath(context: IntegrationContext): string {
  return resolvePluginFilePath(context, SQAA_PLUGIN_FILE);
}

export function resolveOpenCodeCagSkillPath(context: IntegrationContext): string {
  return join(openCodeConfigDir(context), SKILLS_DIR, CAG_SKILL_NAME, 'SKILL.md');
}

export function resolveOpenCodeAgentsMdPath(context: IntegrationContext): string {
  return context.scope === 'global'
    ? join(openCodeConfigDir(context), AGENTS_MD_FILE)
    : join(context.targetRoot, AGENTS_MD_FILE);
}

function createSqaaPluginSubfeature(): SubfeatureDeclaration<OpenCodeIntegrationOptions> {
  return {
    id: SQAA_HOOK_FEATURE_ID,
    displayName: 'Vortex analysis hook',
    required: true,
    resources: [
      wholeFile({
        id: 'opencode-sqaa-plugin',
        displayName: 'OpenCode Vortex analysis plugin',
        targetPath: resolveOpenCodeSqaaPluginPath,
        content: OPENCODE_SQAA_PLUGIN_CONTENT,
        managedMarker: OPENCODE_PLUGIN_MANAGED_MARKER,
      }),
    ],
  };
}

export function resolveOpenCodeMcpConfigPath(context: IntegrationContext): string {
  if (context.scope !== 'global') return join(context.targetRoot, CONFIG_FILE);
  const recorded = context.executionMode === 'update' ? context.attrs?.openCodeMcpFile : undefined;
  if (typeof recorded === 'string' && recorded.trim().length > 0) return recorded;
  if (context.executionMode === 'update') {
    const mcp = context.recordedResources?.find(
      (resource) =>
        resource.path &&
        (resource.id.endsWith(MCP_CONFIG_RESOURCE_ID) || basename(resource.path) === CONFIG_FILE),
    )?.path;
    if (mcp) return mcp;
  }
  return resolveOpenCodeMcpFile(context.targetRoot);
}

function createOpenCodeVortexFeature() {
  const feature = createVortexFeature<OpenCodeIntegrationOptions>([
    createSqaaPluginSubfeature(),
    createContextAugmentationSkillSubfeature<OpenCodeIntegrationOptions>({
      targetPath: resolveOpenCodeCagSkillPath,
      instructionsTargetPath: resolveOpenCodeAgentsMdPath,
    }),
  ]);
  return {
    ...feature,
    replacedIds: [...(feature.replacedIds ?? []), SQAA_INSTRUCTIONS_SUBFEATURE_ID],
    legacyCleanups: [createSqaaInstructionsRemover(resolveOpenCodeAgentsMdPath)],
  };
}

export const openCodeIntegration: IntegrationDeclaration<OpenCodeIntegrationOptions> = {
  id: OPENCODE_INTEGRATION_ID,
  displayName: OPENCODE_DISPLAY_NAME,
  features: [
    createSecretsDetectionFeature<OpenCodeIntegrationOptions>({
      resources: createOpenCodeSecretsDetectionResources(),
    }),
    createOpenCodeVortexFeature(),
    createMcpServerFeature<OpenCodeIntegrationOptions>({
      resolveConfigPath: resolveOpenCodeMcpConfigPath,
      format: 'opencode',
    }),
    {
      ...createAgentPluginFeature<OpenCodeIntegrationOptions>(OPENCODE_INTEGRATION_ID),
      // An undetermined version is unknown only when it could drop a recorded plugin; otherwise the
      // feature is simply unavailable and the manual note explains why.
      isAvailable: ({ options, state }) => ({
        available:
          options.pluginInstallerAvailable ??
          (isAgentPluginRecorded(state, OPENCODE_INTEGRATION_ID) ? undefined : false),
      }),
    },
  ],
};

function createOpenCodeSecretsDetectionResources(): ResourceDeclaration[] {
  return [
    wholeFile({
      id: 'opencode-secrets-plugin',
      displayName: 'OpenCode secrets scanning plugin',
      targetPath: resolveOpenCodeSecretsPluginPath,
      content: OPENCODE_SECRETS_PLUGIN_CONTENT,
      managedMarker: OPENCODE_PLUGIN_MANAGED_MARKER,
    }),
  ];
}
