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

import { CommandFailedError } from '@/core/commands/command-error.ts';
import type { FeatureDeclaration } from '@/core/framework/features';

import { agentPluginManualInstructions, ensureAgentPlugin } from '../agent-plugin.ts';
import type { IntegrateAgentOptions } from '../types.ts';

export const AGENT_PLUGIN_FEATURE_ID = 'agent-plugin';

export function createAgentPluginFeature<TOptions extends IntegrateAgentOptions>(
  integrationId: string,
): FeatureDeclaration<TOptions> {
  return {
    id: AGENT_PLUGIN_FEATURE_ID,
    displayName: 'SonarQube plugin',
    previewDescription: 'Adds SonarQube skills to your agent.',
    recordInstallation: false,
    failureMode: 'skip',
    postFailureExample: {
      title: 'Plugin setup remaining',
      lines: agentPluginManualInstructions(integrationId),
    },
    operations: [
      {
        id: 'install-agent-plugin',
        apply: async (context) => {
          if (!(await ensureAgentPlugin(integrationId, context.targetRoot, context.console))) {
            throw new CommandFailedError('SonarQube plugin setup was skipped.');
          }
        },
      },
    ],
  };
}
