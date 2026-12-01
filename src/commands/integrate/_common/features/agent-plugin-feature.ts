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

import type { FeatureDeclaration } from '@/core/framework/features';

import {
  agentPluginManualInstructions,
  ensureAgentPlugin,
  inspectAgentPlugin,
  removeAgentPlugin,
} from '../agent-plugin.ts';
import type { IntegrateAgentOptions } from '../types.ts';

export const AGENT_PLUGIN_FEATURE_ID = 'agent-plugin';

function agentCommandName(integrationId: string): string {
  if (integrationId === 'claude-code') return 'claude';
  if (integrationId === 'copilot-cli') return 'copilot';
  return integrationId;
}

export function createAgentPluginFeature<TOptions extends IntegrateAgentOptions>(
  integrationId: string,
): FeatureDeclaration<TOptions> {
  return {
    id: AGENT_PLUGIN_FEATURE_ID,
    displayName: 'SonarQube plugin',
    previewDescription: 'Adds SonarQube skills to your agent.',
    recordInstallation: false,
    inspectInstalled: (targetRoot) => inspectAgentPlugin(integrationId, targetRoot),
    postFailureExample: {
      title: 'Plugin setup remaining',
      lines: [
        `→ Check the agent CLI, then re-run: sonar integrate ${agentCommandName(integrationId)}`,
        '→ Or install the plugin manually:',
        ...agentPluginManualInstructions(integrationId).slice(1),
      ],
    },
    operations: [
      {
        id: 'install-agent-plugin',
        undo: (context) => removeAgentPlugin(integrationId, context.targetRoot),
        apply: async (context) => {
          const result = await ensureAgentPlugin(
            integrationId,
            context.targetRoot,
            context.console,
          );
          if (result !== true) {
            const reason =
              typeof result === 'string' ? result : 'Plugin installation was not completed.';
            const agent = agentCommandName(integrationId);
            const retry = reason.includes('command not found on PATH')
              ? `→ Add the ${agent} CLI to your PATH, then re-run: sonar integrate ${agent}`
              : `→ Check the agent CLI, then re-run: sonar integrate ${agent}`;
            return {
              reason,
              instructions: [
                retry,
                '→ Or install the plugin manually:',
                ...agentPluginManualInstructions(integrationId).slice(1),
              ],
            };
          }
          return undefined;
        },
      },
    ],
  };
}
