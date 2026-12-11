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

import { CONTEXT_AUGMENTATION_TOOL_MATCHER } from '@/commands/hook/context-augmentation-hook-subscriber.ts';
import type {
  FeatureAvailability,
  FeatureContainer,
  IntegrationContext,
  IntegrationDeclaration,
  IntegrationInvocation,
  ResourceDeclaration,
  SubfeatureDeclaration,
} from '@/core/framework/features';
import { jsonPatch, wholeFile } from '@/core/framework/features';
import type { RemovableResource, ResourceIdentity } from '@/core/framework/resources';
import {
  resolveClaudeConfigDir,
  resolveClaudeMcpFile,
} from '@/core/host/environment/agent-config-dir.ts';
import type { IntegrationStateAttribute } from '@/core/state/state.ts';

import { isCagHookOrgAllowed } from '../_common/context-augmentation.ts';
import { contextAugmentationBinaryDependency } from '../_common/context-augmentation-dependency.ts';
import { createAgentPluginFeature } from '../_common/features/agent-plugin-feature.ts';
import { createCompletionAnalysisHookSubfeature } from '../_common/features/completion-analysis-hook-feature.ts';
import {
  createContextAugmentationSubfeature,
  SESSION_START_SCRIPT_REL,
  VORTEX_HOOK_MARKER,
} from '../_common/features/context-augmentation-feature.ts';
import { createMcpServerFeature } from '../_common/features/mcp-server-feature.ts';
import { createSecretsDetectionFeature } from '../_common/features/secrets-detection-feature.ts';
import { createSonarSecretsHooksResources } from '../_common/features/sonar-secrets-hooks-feature.ts';
import {
  createSqaaInstructionsRemover,
  SQAA_HOOK_FEATURE_ID,
  SQAA_INSTRUCTIONS_SUBFEATURE_ID,
} from '../_common/features/sqaa-instructions-feature.ts';
import {
  buildUnixHookScript,
  buildWindowsHookScript,
  createAgentHookEntry,
  removeAgentHooks,
  resolveAgentHookScriptPath,
  upsertAgentHooks,
} from '../_common/hooks.ts';
import type { IntegrateAgentOptions } from '../_common/types.ts';
import {
  CLAUDE_VORTEX_FEATURE_ID,
  createVortexFeature,
  VORTEX_FEATURE_ID,
} from '../_common/vortex.ts';
import type { ClaudeHookSubfeature } from './hook-container-feature.ts';
import { createPostToolUseDispatchResources } from './hook-container-feature.ts';

const CLAUDE_CONFIG_DIR = '.claude';

export function claudeConfigDir(context: IntegrationContext): string {
  if (context.scope !== 'global') return join(context.targetRoot, '.claude');
  const recorded = context.executionMode === 'update' ? context.attrs?.claudeConfigDir : undefined;
  if (typeof recorded === 'string' && recorded.trim().length > 0) return recorded;
  if (context.executionMode === 'update') {
    const settings = context.recordedResources?.find(
      (resource) => resource.path && basename(resource.path) === SETTINGS_FILE,
    )?.path;
    if (settings) return dirname(settings);
  }
  return resolveClaudeConfigDir(context.targetRoot);
}

export function claudeHookContext(context: IntegrationContext): IntegrationContext {
  if (context.scope !== 'global') return context;
  const configDir = claudeConfigDir(context);
  return { ...context, hookConfigRoot: configDir };
}

const SETTINGS_FILE = 'settings.json';
const CLAUDE_MD_FILE = 'CLAUDE.md';
const PRETOOL_SCRIPT_REL = 'sonar-secrets/build-scripts/pretool-secrets';
const PROMPT_SCRIPT_REL = 'sonar-secrets/build-scripts/prompt-secrets';
const POSTTOOLUSEFAILURE_SCRIPT_REL = 'sonar-posttoolusefailure/build-scripts/posttoolusefailure';

export const CLAUDE_INTEGRATION_ID = 'claude-code';
export const CONTEXT_AUGMENTATION_HOOK_FEATURE_ID = 'context-augmentation-hook';
export const CLAUDE_HOOKS_CONFIG_RESOURCE_ID = 'claude-hooks-config';
const CLAUDE_DISPLAY_NAME = 'Claude Code';

export type ClaudeIntegrationOptions = IntegrateAgentOptions;

const sqaaPostToolUseSubfeature: ClaudeHookSubfeature<ClaudeIntegrationOptions> = {
  id: 'sqaa-posttooluse',
  displayName: 'Vortex analysis',
  matcher: 'Edit|Write',
  required: true,
};

const cagPostToolUseSubfeature: ClaudeHookSubfeature<ClaudeIntegrationOptions> = {
  id: 'cag-posttooluse',
  displayName: 'Vortex context augmentation hook',
  matcher: CONTEXT_AUGMENTATION_TOOL_MATCHER,
  dependencies: [contextAugmentationBinaryDependency],
  required: true,
  isAvailable: (invocation) => isCagHookAvailable(invocation),
  migrationEligible: isCagHookAllowedForAttrs,
};

const claudePostToolUseDispatchResources = createPostToolUseDispatchResources({
  id: SQAA_HOOK_FEATURE_ID,
  displayName: 'Vortex analysis hook',
  configDir: CLAUDE_CONFIG_DIR,
  resolveContext: claudeHookContext,
  marker: 'sonar-sqaa',
  scriptPath: 'sonar-sqaa/build-scripts/posttool-sqaa',
  scriptDisplayName: 'Claude PostToolUse hook script',
  scriptContent: {
    unix: buildUnixHookScript('claude-post-tool-use'),
    windows: buildWindowsHookScript('claude-post-tool-use'),
  },
  settingsPath: resolveClaudeSettingsPath,
  subfeatures: [sqaaPostToolUseSubfeature, cagPostToolUseSubfeature],
});

/**
 * Starts from the shared default (`createVortexFeature`) and overrides
 * `id`/`replacedIds`/`resources` to also absorb the old standalone
 * `sonar-sqaa-hook` container — see `CLAUDE_VORTEX_FEATURE_ID`.
 */
const claudeVortexFeature: FeatureContainer<ClaudeIntegrationOptions> = (() => {
  const defaultVortex = createVortexFeature<ClaudeIntegrationOptions>(
    [
      createCompletionAnalysisHookSubfeature<ClaudeIntegrationOptions>({
        agent: 'claude',
        configDir: CLAUDE_CONFIG_DIR,
        resolveContext: claudeHookContext,
        settingsPath: resolveClaudeSettingsPath,
      }),
      createContextAugmentationSubfeature<ClaudeIntegrationOptions>({
        agent: 'claude',
        scriptPath: (context) =>
          resolveAgentHookScriptPath(
            claudeHookContext(context),
            CLAUDE_CONFIG_DIR,
            SESSION_START_SCRIPT_REL,
          ),
        hookConfigResource: createCagHookConfigResource(),
      }),
      createContextAugmentationFailureHookSubfeature(),
      sqaaPostToolUseSubfeature,
      cagPostToolUseSubfeature,
    ],
    resolveClaudeSkillPath,
  );

  return {
    ...defaultVortex,
    id: CLAUDE_VORTEX_FEATURE_ID,
    replacedIds: [
      ...(defaultVortex.replacedIds ?? []),
      VORTEX_FEATURE_ID,
      SQAA_HOOK_FEATURE_ID,
      SQAA_INSTRUCTIONS_SUBFEATURE_ID,
    ],
    resources: claudePostToolUseDispatchResources,
    legacyCleanups: [
      ...(defaultVortex.legacyCleanups ?? []),
      createSqaaInstructionsRemover(resolveClaudeMdPath),
    ].map(includeDefaultClaudeCleanup),
  };
})();

export const claudeIntegration: IntegrationDeclaration<ClaudeIntegrationOptions> = {
  id: CLAUDE_INTEGRATION_ID,
  displayName: CLAUDE_DISPLAY_NAME,
  features: [
    createSecretsDetectionFeature<ClaudeIntegrationOptions>({
      resources: createClaudeSecretsDetectionResources(),
    }),
    claudeVortexFeature,
    createMcpServerFeature<ClaudeIntegrationOptions>({
      resolveConfigPath: resolveClaudeMcpConfigPath,
    }),
    createAgentPluginFeature(CLAUDE_INTEGRATION_ID),
  ],
};

function isCagHookAllowedForAttrs(
  attrs: Record<string, IntegrationStateAttribute> | undefined,
): boolean {
  const orgKey = typeof attrs?.orgKey === 'string' ? attrs.orgKey : undefined;
  return isCagHookOrgAllowed(orgKey);
}

function isCagHookAvailable(
  invocation: IntegrationInvocation<ClaudeIntegrationOptions>,
): FeatureAvailability {
  return { available: isCagHookAllowedForAttrs(invocation.attrs) };
}

function createCagHookConfigResource(): ResourceDeclaration {
  return jsonPatch({
    id: CLAUDE_HOOKS_CONFIG_RESOURCE_ID,
    displayName: 'Claude session start hook configuration',
    targetPath: resolveClaudeSettingsPath,
    defaultValue: { hooks: {} },
    patch: (document, context) =>
      upsertAgentHooks(document, [
        createSessionStartHookEntry(context, 'SessionStart', 'startup|clear'),
        createSessionStartHookEntry(context, 'SubagentStart', undefined),
      ]),
    removePatch: (document) => removeAgentHooks(document, [VORTEX_HOOK_MARKER]),
  });
}

function createSessionStartHookEntry(
  context: IntegrationContext,
  eventType: string,
  matcher: string | undefined,
) {
  return createAgentHookEntry(
    claudeHookContext(context),
    CLAUDE_CONFIG_DIR,
    eventType,
    matcher,
    VORTEX_HOOK_MARKER,
    SESSION_START_SCRIPT_REL,
  );
}

function createContextAugmentationFailureHookSubfeature(): SubfeatureDeclaration<ClaudeIntegrationOptions> {
  return {
    id: CONTEXT_AUGMENTATION_HOOK_FEATURE_ID,
    displayName: 'Vortex context augmentation failure hook',
    required: true,
    isAvailable: (invocation) => isCagHookAvailable(invocation),
    migrationEligible: isCagHookAllowedForAttrs,
    dependencies: [contextAugmentationBinaryDependency],
    resources: [
      wholeFile({
        id: 'posttoolusefailure-script',
        displayName: 'Claude PostToolUseFailure hook script',
        targetPath: (context) =>
          resolveAgentHookScriptPath(
            claudeHookContext(context),
            CLAUDE_CONFIG_DIR,
            POSTTOOLUSEFAILURE_SCRIPT_REL,
          ),
        content: {
          unix: buildUnixHookScript('claude-post-tool-use-failure'),
          windows: buildWindowsHookScript('claude-post-tool-use-failure'),
        },
        executable: true,
      }),
      jsonPatch({
        id: 'claude-settings-posttoolusefailure-hook',
        displayName: 'Claude PostToolUseFailure hook configuration',
        targetPath: resolveClaudeSettingsPath,
        defaultValue: { hooks: {} },
        patch: (document, context) =>
          upsertAgentHooks(document, [
            createAgentHookEntry(
              claudeHookContext(context),
              CLAUDE_CONFIG_DIR,
              'PostToolUseFailure',
              CONTEXT_AUGMENTATION_TOOL_MATCHER,
              'sonar-posttoolusefailure',
              POSTTOOLUSEFAILURE_SCRIPT_REL,
            ),
          ]),
        removePatch: (document) => removeAgentHooks(document, ['sonar-posttoolusefailure']),
      }),
    ],
  };
}

function resolveClaudeSettingsPath(context: IntegrationContext): string {
  return join(claudeConfigDir(context), SETTINGS_FILE);
}

function resolveClaudeMdPath(context: IntegrationContext): string {
  return context.scope === 'global'
    ? join(claudeConfigDir(context), CLAUDE_MD_FILE)
    : join(context.targetRoot, CLAUDE_MD_FILE);
}

function resolveClaudeMcpConfigPath(context: IntegrationContext): string {
  if (context.scope !== 'global') return join(context.targetRoot, '.mcp.json');
  const recorded = context.executionMode === 'update' ? context.attrs?.claudeMcpFile : undefined;
  if (typeof recorded === 'string' && recorded.trim().length > 0) return recorded;
  if (context.executionMode === 'update') {
    const mcp = context.recordedResources?.find(
      (resource) => resource.path && basename(resource.path) === '.claude.json',
    )?.path;
    if (mcp) return mcp;
  }
  return resolveClaudeMcpFile(context.targetRoot);
}

function resolveClaudeSkillPath(context: IntegrationContext): string {
  return join(claudeConfigDir(context), 'skills', 'sonar-context-augmentation', 'SKILL.md');
}

function createClaudeSecretsDetectionResources(): ResourceDeclaration[] {
  return createSonarSecretsHooksResources({
    configDir: CLAUDE_CONFIG_DIR,
    resolveContext: claudeHookContext,
    hooksConfigFileName: SETTINGS_FILE,
    scripts: [
      {
        id: 'pretool-secrets-script',
        displayName: 'Claude PreToolUse hook script',
        scriptPath: PRETOOL_SCRIPT_REL,
        content: {
          unix: buildUnixHookScript('claude-pre-tool-use'),
          windows: buildWindowsHookScript('claude-pre-tool-use'),
        },
      },
      {
        id: 'prompt-secrets-script',
        displayName: 'Claude UserPromptSubmit hook script',
        scriptPath: PROMPT_SCRIPT_REL,
        content: {
          unix: buildUnixHookScript('claude-prompt-submit'),
          windows: buildWindowsHookScript('claude-prompt-submit'),
        },
      },
    ],
    hookEntries: [
      {
        eventType: 'PreToolUse',
        matcher: 'Read',
        marker: 'sonar-secrets',
        scriptPath: PRETOOL_SCRIPT_REL,
      },
      {
        eventType: 'UserPromptSubmit',
        matcher: '*',
        marker: 'sonar-secrets',
        scriptPath: PROMPT_SCRIPT_REL,
      },
    ],
  });
}

function includeDefaultClaudeCleanup(
  cleanup: ResourceIdentity & RemovableResource,
): ResourceIdentity & RemovableResource {
  return {
    id: cleanup.id,
    resourceType: cleanup.resourceType,
    version: cleanup.version,
    async remove(context) {
      await cleanup.remove(context);
      if (context.scope !== 'global') return;
      const defaultDir = join(context.targetRoot, '.claude');
      if (claudeConfigDir(context) === defaultDir) return;
      await cleanup.remove({
        ...context,
        executionMode: 'update',
        attrs: { ...context.attrs, claudeConfigDir: defaultDir },
      });
    },
  };
}
