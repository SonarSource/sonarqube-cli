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

import { join } from 'node:path';

import type {
  IntegrationContext,
  IntegrationDeclaration,
  ResourceDeclaration,
} from '@/core/framework/features';
import { jsonPatch, textSnippetRemover, wholeFile } from '@/core/framework/features';

import { createAgentPluginFeature } from '../_common/features/agent-plugin-feature.ts';
import {
  createCompletionAnalysisHookSubfeature,
  STOP_SCRIPT_REL,
} from '../_common/features/completion-analysis-hook-feature.ts';
import {
  createContextAugmentationSubfeature,
  SESSION_START_SCRIPT_REL,
  VORTEX_HOOK_MARKER,
} from '../_common/features/context-augmentation-feature.ts';
import { createMcpServerFeature } from '../_common/features/mcp-server-feature.ts';
import { createSecretsDetectionFeature } from '../_common/features/secrets-detection-feature.ts';
import {
  createSqaaInstructionsRemover,
  SQAA_INSTRUCTIONS_SUBFEATURE_ID,
} from '../_common/features/sqaa-instructions-feature.ts';
import {
  buildUnixHookScript,
  buildWindowsHookScript,
  hookScriptExtension,
  resolveAgentHookScriptPath,
  SONAR_SECRETS_MARKER,
} from '../_common/hooks.ts';
import { sonarBeginMarker, sonarEndMarker } from '../_common/instructions-templates.ts';
import type { IntegrateAgentOptions } from '../_common/types.ts';
import { createVortexFeature } from '../_common/vortex.ts';
import {
  buildCopilotHookEntry,
  HOOKS_JSON,
  hookScriptName,
  PROJECT_HOOKS_REL_DIR,
  removeCopilotHooks,
  resolveCopilotHookCommandPath,
  SCRIPT_REL_DIR,
  upsertCopilotHooks,
} from './hooks.ts';

export const COPILOT_INTEGRATION_ID = 'copilot-cli';
export const COPILOT_HOOKS_CONFIG_RESOURCE_ID = 'copilot-hooks-config';
const COPILOT_DISPLAY_NAME = 'Copilot';
const PROMPT_SECRETS_MARKER = 'sonar-prompt-secrets';
const INSTRUCTIONS_FILENAME = 'sonarqube.instructions.md';
const PROJECT_INSTRUCTIONS_REL_DIR = join('.github', 'instructions');

export type CopilotIntegrationOptions = IntegrateAgentOptions;

export const copilotIntegration: IntegrationDeclaration<CopilotIntegrationOptions> = {
  id: COPILOT_INTEGRATION_ID,
  displayName: COPILOT_DISPLAY_NAME,
  features: [
    createSecretsDetectionFeature<CopilotIntegrationOptions>({
      resources: createCopilotSecretsDetectionResources(),
      replacedIds: ['pre-tool-use-hook', 'prompt-secrets-hook', 'prompt-secrets-instructions'],
      legacyCleanups: [
        textSnippetRemover({
          id: 'prompt-secrets-instructions-file',
          targetPath: resolveInstructionsPath,
          startMarker: sonarBeginMarker('copilot-prompt-secrets'),
          endMarker: sonarEndMarker('copilot-prompt-secrets'),
        }),
      ],
    }),
    createCopilotVortexFeature(),
    createMcpServerFeature<CopilotIntegrationOptions>({
      resolveConfigPath: resolveCopilotMcpConfigPath,
    }),
    createAgentPluginFeature(COPILOT_INTEGRATION_ID),
  ],
};

function createCopilotVortexFeature() {
  const feature = createVortexFeature<CopilotIntegrationOptions>(
    [
      createCompletionAnalysisHookSubfeature<CopilotIntegrationOptions>({
        agent: 'copilot',
        configDir: '.copilot',
        settingsPath: resolveHooksJsonPath,
        hookConfigResource: createCompletionHookConfigResource(),
      }),
      createContextAugmentationSubfeature<CopilotIntegrationOptions>({
        agent: 'copilot',
        scriptPath: resolveCagHookScriptPath,
        hookConfigResource: createCagHookConfigResource(),
      }),
    ],
    { integrationId: COPILOT_INTEGRATION_ID, path: resolveCopilotSkillPath },
  );
  return {
    ...feature,
    replacedIds: [...(feature.replacedIds ?? []), SQAA_INSTRUCTIONS_SUBFEATURE_ID],
    legacyCleanups: [
      ...(feature.legacyCleanups ?? []),
      createSqaaInstructionsRemover(resolveInstructionsPath),
    ],
  };
}

function createCompletionHookConfigResource(): ResourceDeclaration {
  return jsonPatch({
    id: 'completion-analysis-hook-config',
    displayName: 'Copilot completion analysis hook configuration',
    targetPath: resolveHooksJsonPath,
    defaultValue: { version: 1, hooks: {} },
    patch: (document, context) =>
      upsertCopilotHooks(document, 'sonar-stop', {
        agentStop: buildCopilotHookEntry(
          resolveCopilotHookCommandPath(
            context,
            resolveAgentHookScriptPath(context, '.copilot', STOP_SCRIPT_REL),
          ),
        ),
      }),
    removePatch: (document) => removeCopilotHooks(document, ['sonar-stop']),
  });
}

function createCagHookConfigResource(): ResourceDeclaration {
  return jsonPatch({
    id: COPILOT_HOOKS_CONFIG_RESOURCE_ID,
    displayName: 'Copilot session start hook configuration',
    targetPath: resolveHooksJsonPath,
    defaultValue: { version: 1, hooks: {} },
    patch: (document, context) => {
      const entry = buildCopilotHookEntry(
        resolveCopilotHookCommandPath(context, resolveCagHookScriptPath(context)),
      );
      return upsertCopilotHooks(document, VORTEX_HOOK_MARKER, {
        sessionStart: entry,
        subagentStart: entry,
      });
    },
    removePatch: (document) => removeCopilotHooks(document, [VORTEX_HOOK_MARKER]),
  });
}

function resolveCopilotHookScriptPath(context: IntegrationContext): string {
  return join(resolveHooksDir(context), SCRIPT_REL_DIR, hookScriptName());
}

function resolvePromptSecretsHookScriptPath(context: IntegrationContext): string {
  return join(
    resolveHooksDir(context),
    PROMPT_SECRETS_MARKER,
    'build-scripts',
    `prompt-secrets${hookScriptExtension()}`,
  );
}

function resolveCagHookScriptPath(context: IntegrationContext): string {
  return join(resolveHooksDir(context), `${SESSION_START_SCRIPT_REL}${hookScriptExtension()}`);
}

function resolveHooksJsonPath(context: IntegrationContext): string {
  return join(resolveHooksDir(context), HOOKS_JSON);
}

function resolveCopilotMcpConfigPath(context: IntegrationContext): string {
  return context.scope === 'global'
    ? join(context.targetRoot, '.copilot', 'mcp-config.json')
    : join(context.targetRoot, '.mcp.json');
}

function resolveCopilotSkillPath(context: IntegrationContext): string {
  return join(context.targetRoot, '.github', 'skills', 'sonar-context-augmentation', 'SKILL.md');
}

function resolveInstructionsPath(context: IntegrationContext): string {
  return context.scope === 'global'
    ? join(context.targetRoot, '.copilot', 'instructions', INSTRUCTIONS_FILENAME)
    : join(context.targetRoot, PROJECT_INSTRUCTIONS_REL_DIR, INSTRUCTIONS_FILENAME);
}

function resolveHooksDir(context: IntegrationContext): string {
  return context.scope === 'global'
    ? join(context.targetRoot, '.copilot', 'hooks')
    : join(context.targetRoot, PROJECT_HOOKS_REL_DIR);
}

function createCopilotSecretsDetectionResources(): ResourceDeclaration[] {
  return [
    wholeFile({
      id: 'pretool-secrets-script',
      displayName: 'Copilot pre-tool-use hook script',
      targetPath: resolveCopilotHookScriptPath,
      content: {
        unix: buildUnixHookScript('copilot-pre-tool-use'),
        windows: buildWindowsHookScript('copilot-pre-tool-use'),
      },
      executable: true,
    }),
    jsonPatch({
      id: 'copilot-hooks-config',
      displayName: 'Copilot hooks configuration',
      targetPath: resolveHooksJsonPath,
      defaultValue: { version: 1, hooks: {} },
      patch: (document, context) =>
        upsertCopilotHooks(document, SONAR_SECRETS_MARKER, {
          preToolUse: buildCopilotHookEntry(
            resolveCopilotHookCommandPath(context, resolveCopilotHookScriptPath(context)),
          ),
        }),
      removePatch: (document) => removeCopilotHooks(document, [SONAR_SECRETS_MARKER]),
    }),

    wholeFile({
      id: 'prompt-secrets-script',
      displayName: 'Copilot prompt secrets hook script',
      targetPath: resolvePromptSecretsHookScriptPath,
      content: {
        unix: buildUnixHookScript('agent-secrets-masking --agent copilot'),
        windows: buildWindowsHookScript('agent-secrets-masking --agent copilot'),
      },
      executable: true,
    }),
    jsonPatch({
      id: 'copilot-prompt-secrets-hooks-config',
      displayName: 'Copilot prompt secrets hook configuration',
      targetPath: resolveHooksJsonPath,
      defaultValue: { version: 1, hooks: {} },
      patch: (document, context) =>
        upsertCopilotHooks(document, PROMPT_SECRETS_MARKER, {
          userPromptTransformed: buildCopilotHookEntry(
            resolveCopilotHookCommandPath(context, resolvePromptSecretsHookScriptPath(context)),
          ),
        }),
      removePatch: (document) => removeCopilotHooks(document, [PROMPT_SECRETS_MARKER]),
    }),
  ];
}
