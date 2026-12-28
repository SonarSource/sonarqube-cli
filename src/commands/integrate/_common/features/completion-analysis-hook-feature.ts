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

import type { StopAgent } from '@/commands/hook/agent-stop/types.ts';
import type {
  IntegrationContext,
  ResourceDeclaration,
  SubfeatureDeclaration,
} from '@/core/framework/features';
import { jsonPatch, wholeFile } from '@/core/framework/features';

import {
  buildUnixHookScript,
  buildWindowsHookScript,
  createAgentHookEntry,
  removeAgentHooks,
  resolveAgentHookScriptPath,
  upsertAgentHooks,
} from '../hooks.ts';
import type { IntegrateAgentOptions } from '../types.ts';

export const COMPLETION_ANALYSIS_HOOK_FEATURE_ID = 'completion-analysis-hook';

export const STOP_SCRIPT_REL = 'sonar-stop/build-scripts/stop';

interface CompletionAnalysisHookConfig {
  agent: StopAgent;
  configDir: string;
  turnStart?: { eventType: string };
  settingsPath: (context: IntegrationContext) => string;
  hookConfigResource?: ResourceDeclaration;
  additionalResources?: ResourceDeclaration[];
  // Devin's OS-specific config directory may live outside the home directory used as targetRoot.
  resolveContext?: (context: IntegrationContext) => IntegrationContext;
}

export function createCompletionAnalysisHookSubfeature<TOptions extends IntegrateAgentOptions>({
  agent,
  configDir,
  settingsPath,
  turnStart,
  hookConfigResource,
  additionalResources = [],
  resolveContext = (context) => context,
}: CompletionAnalysisHookConfig): SubfeatureDeclaration<TOptions> {
  return {
    id: COMPLETION_ANALYSIS_HOOK_FEATURE_ID,
    displayName: 'Vortex completion analysis hook',
    required: true,
    resources: [
      ...additionalResources,
      ...(turnStart
        ? turnStartResources(agent, turnStart.eventType, configDir, settingsPath, resolveContext)
        : []),
      wholeFile({
        id: 'completion-analysis-hook-script',
        displayName: 'Completion analysis hook script',
        targetPath: (context) =>
          resolveAgentHookScriptPath(resolveContext(context), configDir, STOP_SCRIPT_REL),
        content: {
          unix: buildUnixHookScript(`agent-stop --agent ${agent}`),
          windows: buildWindowsHookScript(`agent-stop --agent ${agent}`),
        },
        executable: true,
      }),
      hookConfigResource ??
        jsonPatch({
          id: 'completion-analysis-hook-config',
          displayName: 'Completion analysis hook configuration',
          targetPath: settingsPath,
          defaultValue: { hooks: {} },
          patch: (document, context) =>
            upsertAgentHooks(document, [
              createAgentHookEntry(
                resolveContext(context),
                configDir,
                'Stop',
                undefined,
                'sonar-stop',
                STOP_SCRIPT_REL,
              ),
            ]),
          removePatch: (document) => removeAgentHooks(document, ['sonar-stop']),
        }),
    ],
  };
}

function turnStartResources(
  agent: StopAgent,
  eventType: string,
  configDir: string,
  settingsPath: (context: IntegrationContext) => string,
  resolveContext: (context: IntegrationContext) => IntegrationContext,
): ResourceDeclaration[] {
  const scriptRel = 'sonar-turn-start/build-scripts/turn-start';
  return [
    wholeFile({
      id: 'completion-analysis-turn-start-script',
      displayName: 'Turn baseline hook script',
      targetPath: (context) =>
        resolveAgentHookScriptPath(resolveContext(context), configDir, scriptRel),
      content: {
        unix: buildUnixHookScript(`agent-turn-start --agent ${agent}`),
        windows: buildWindowsHookScript(`agent-turn-start --agent ${agent}`),
      },
      executable: true,
    }),
    jsonPatch({
      id: 'completion-analysis-turn-start-config',
      displayName: 'Turn baseline hook configuration',
      targetPath: settingsPath,
      defaultValue: { hooks: {} },
      patch: (document, context) =>
        upsertAgentHooks(document, [
          createAgentHookEntry(
            resolveContext(context),
            configDir,
            eventType,
            undefined,
            'sonar-turn-start',
            scriptRel,
          ),
        ]),
      removePatch: (document) => removeAgentHooks(document, ['sonar-turn-start']),
    }),
  ];
}
