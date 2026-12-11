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
import { jsonPatch, textSnippetRemover, wholeFile } from '@/core/framework/features';
import { resolveCodexConfigDir } from '@/core/host/environment/agent-config-dir.ts';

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
import { sonarBeginMarker, sonarEndMarker } from '../_common/instructions-templates.ts';
import type { IntegrateAgentOptions } from '../_common/types.ts';
import { createVortexFeature } from '../_common/vortex.ts';

const CODEX_CONFIG_DIR = '.codex';
const HOOKS_FILE = 'hooks.json';
const CONFIG_TOML_FILE = 'config.toml';
const AGENTS_MD_FILE = 'AGENTS.md';
const PROMPT_SCRIPT_REL = 'sonar-secrets/build-scripts/prompt-secrets';
const POSTTOOL_SECRETS_SCRIPT_REL = 'sonar-secrets/build-scripts/posttool-secrets';
const POSTTOOL_SQAA_SCRIPT_REL = 'sonar-sqaa/build-scripts/posttool-sqaa';
const SESSION_START_CONTEXT_LIMIT = 5_000;

export function codexConfigDir(context: IntegrationContext): string {
  if (context.scope !== 'global') return join(context.targetRoot, CODEX_CONFIG_DIR);
  const recorded = context.executionMode === 'update' ? context.attrs?.codexConfigDir : undefined;
  if (typeof recorded === 'string' && recorded.trim().length > 0) return recorded;
  if (context.executionMode === 'update') {
    const configPath = context.recordedResources?.find(
      (resource) =>
        resource.path &&
        (basename(resource.path) === HOOKS_FILE || basename(resource.path) === CONFIG_TOML_FILE),
    )?.path;
    if (configPath) return dirname(configPath);
  }
  return resolveCodexConfigDir(context.targetRoot);
}

export function codexHookContext(context: IntegrationContext): IntegrationContext {
  if (context.scope !== 'global') return context;
  return { ...context, hookConfigRoot: codexConfigDir(context) };
}

export const CODEX_INTEGRATION_ID = 'codex';
export const CODEX_HOOKS_CONFIG_RESOURCE_ID = 'codex-hooks-config';
const CODEX_DISPLAY_NAME = 'Codex';

export type CodexIntegrationOptions = IntegrateAgentOptions;

const codexVortexFeature = (() => {
  const feature = createVortexFeature<CodexIntegrationOptions>(
    [
      createSqaaPostToolUseHookSubfeature(),
      createCompletionAnalysisHookSubfeature<CodexIntegrationOptions>({
        agent: 'codex',
        configDir: CODEX_CONFIG_DIR,
        resolveContext: codexHookContext,
        settingsPath: resolveCodexHooksPath,
      }),
      createContextAugmentationSubfeature<CodexIntegrationOptions>({
        agent: 'codex',
        scriptPath: (context) =>
          resolveAgentHookScriptPath(
            codexHookContext(context),
            CODEX_CONFIG_DIR,
            SESSION_START_SCRIPT_REL,
          ),
        hookConfigResource: createCagHookConfigResource(),
      }),
    ],
    resolveCodexSkillPath,
  );
  return {
    ...feature,
    replacedIds: [...(feature.replacedIds ?? []), SQAA_INSTRUCTIONS_SUBFEATURE_ID],
    legacyCleanups: [
      ...(feature.legacyCleanups ?? []),
      createSqaaInstructionsRemover(resolveCodexAgentsMdPath),
    ],
  };
})();

export const codexIntegration: IntegrationDeclaration<CodexIntegrationOptions> = {
  id: CODEX_INTEGRATION_ID,
  displayName: CODEX_DISPLAY_NAME,
  features: [
    createSecretsDetectionFeature<CodexIntegrationOptions>({
      resources: createCodexSecretsDetectionResources(),
      replacedIds: ['secrets-instructions'],
      legacyCleanups: [
        textSnippetRemover({
          id: 'codex-secrets-instructions',
          targetPath: resolveCodexAgentsMdPath,
          startMarker: sonarBeginMarker('codex-secrets-on-read'),
          endMarker: sonarEndMarker('codex-secrets-on-read'),
        }),
      ],
    }),
    codexVortexFeature,
    createMcpServerFeature<CodexIntegrationOptions>({
      resolveConfigPath: resolveCodexMcpConfigPath,
      format: 'toml',
    }),
    createAgentPluginFeature(CODEX_INTEGRATION_ID),
  ],
};

function createCagHookConfigResource(): ResourceDeclaration {
  return jsonPatch({
    id: CODEX_HOOKS_CONFIG_RESOURCE_ID,
    displayName: 'Codex session start hook configuration',
    targetPath: resolveCodexHooksPath,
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
    codexHookContext(context),
    CODEX_CONFIG_DIR,
    eventType,
    matcher,
    VORTEX_HOOK_MARKER,
    SESSION_START_SCRIPT_REL,
    { additionalContextLimit: SESSION_START_CONTEXT_LIMIT },
  );
}

function createSqaaPostToolUseHookSubfeature(): SubfeatureDeclaration<CodexIntegrationOptions> {
  return {
    id: SQAA_HOOK_FEATURE_ID,
    displayName: 'Vortex analysis hook',
    required: true,
    resources: [
      wholeFile({
        id: 'posttool-sqaa-script',
        displayName: 'Codex PostToolUse hook script',
        targetPath: (context) =>
          resolveAgentHookScriptPath(
            codexHookContext(context),
            CODEX_CONFIG_DIR,
            POSTTOOL_SQAA_SCRIPT_REL,
          ),
        content: {
          unix: buildUnixHookScript('codex-post-tool-use'),
          windows: buildWindowsHookScript('codex-post-tool-use'),
        },
        executable: true,
      }),
      jsonPatch({
        id: 'codex-hooks-sqaa-hook',
        displayName: 'Codex Vortex analysis hook configuration',
        targetPath: resolveCodexHooksPath,
        defaultValue: { hooks: {} },
        patch: (document, context) =>
          upsertAgentHooks(document, [
            createAgentHookEntry(
              codexHookContext(context),
              CODEX_CONFIG_DIR,
              'PostToolUse',
              'apply_patch',
              'sonar-sqaa',
              POSTTOOL_SQAA_SCRIPT_REL,
            ),
          ]),
        removePatch: (document) => removeAgentHooks(document, ['sonar-sqaa']),
      }),
    ],
  };
}

function resolveCodexAgentsMdPath(context: IntegrationContext): string {
  // Codex reads project guidance from `AGENTS.md` at the repository root, and
  // global guidance from `<CODEX_HOME>/AGENTS.md` (default `~/.codex/AGENTS.md`).
  return context.scope === 'global'
    ? join(codexConfigDir(context), AGENTS_MD_FILE)
    : join(context.targetRoot, AGENTS_MD_FILE);
}

function resolveCodexHooksPath(context: IntegrationContext): string {
  return join(codexConfigDir(context), HOOKS_FILE);
}

function resolveCodexMcpConfigPath(context: IntegrationContext): string {
  return join(codexConfigDir(context), CONFIG_TOML_FILE);
}

function resolveCodexSkillPath(context: IntegrationContext): string {
  return join(context.targetRoot, '.agents', 'skills', 'sonar-context-augmentation', 'SKILL.md');
}

function createCodexSecretsDetectionResources(): ResourceDeclaration[] {
  return createSonarSecretsHooksResources({
    configDir: CODEX_CONFIG_DIR,
    resolveContext: codexHookContext,
    hooksConfigFileName: HOOKS_FILE,
    scripts: [
      {
        id: 'posttool-secrets-script',
        displayName: 'Codex PostToolUse secrets hook script',
        scriptPath: POSTTOOL_SECRETS_SCRIPT_REL,
        content: {
          unix: buildUnixHookScript('agent-secrets-masking --agent codex'),
          windows: buildWindowsHookScript('agent-secrets-masking --agent codex'),
        },
      },
      {
        id: 'prompt-secrets-script',
        displayName: 'Codex UserPromptSubmit hook script',
        scriptPath: PROMPT_SCRIPT_REL,
        content: {
          unix: buildUnixHookScript('codex-prompt-submit'),
          windows: buildWindowsHookScript('codex-prompt-submit'),
        },
      },
    ],
    hookEntries: [
      {
        eventType: 'PostToolUse',
        matcher: '*',
        marker: 'sonar-secrets',
        scriptPath: POSTTOOL_SECRETS_SCRIPT_REL,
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
