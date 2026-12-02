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

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { parse } from 'smol-toml';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import type { CommandAuthenticatedInvocationContext } from '@/core/commands/invocation-context.ts';
import {
  ANTIGRAVITY_GLOBAL_HOOKS_JSON,
  ANTIGRAVITY_GLOBAL_MCP_CONFIG_JSON,
  CURSOR_CONFIG_DIR,
} from '@/core/config-constants.ts';
import { resolveDevinConfigDir } from '@/core/host/environment/devin-config-dir.ts';
import {
  agentDisplayName,
  type DetectedAgentId,
  detectInstalledAgents,
} from '@/core/host/environment/installed-agent-detector.ts';
import type { CliState } from '@/core/state/state.ts';
import { loadState } from '@/core/state/state-repository.ts';
import type { Console } from '@/core/ui/console.ts';

import { COPILOT_PROMPT_SECRETS_MARKER } from '../copilot/hooks.ts';
import {
  AGENT_INTEGRATION_HANDLERS,
  AGENT_INTEGRATION_IDS,
  BULK_SETUP_OPTIONS,
} from '../integration-handlers.ts';
import { withAgentInstallLock } from './agent-install-lock.ts';
import { MCP_CONFIG_RESOURCE_ID } from './features/mcp-server-feature.ts';

type AgentSetupStatus = 'Ready to configure' | 'Already configured' | 'Skipped' | 'Needs review';

const SONAR_MCP = /"sonarqube"\s*:|\[mcp_servers\.(?:["']sonarqube["']|sonarqube)\]/i;
const SONAR_HOOK = /sonar-(?:secrets|sqaa|vortex|context-augmentation|agentic-analysis)/i;

function configFiles(agent: DetectedAgentId): string[] {
  const home = homedir();
  const files = {
    antigravity: [
      ANTIGRAVITY_GLOBAL_HOOKS_JSON,
      ANTIGRAVITY_GLOBAL_MCP_CONFIG_JSON,
      join(home, '.gemini', 'GEMINI.md'),
    ],
    claude: [join(home, '.claude.json'), join(home, '.claude', 'settings.json')],
    codex: [join(home, '.codex', 'hooks.json'), join(home, '.codex', 'config.toml')],
    copilot: [
      join(home, '.copilot', 'hooks', 'hooks.json'),
      join(home, '.copilot', 'mcp-config.json'),
    ],
    cursor: [
      join(home, CURSOR_CONFIG_DIR, 'hooks.json'),
      join(home, CURSOR_CONFIG_DIR, 'mcp.json'),
    ],
    devin: ['config.json', 'mcp_config.json'].map((file) =>
      join(resolveDevinConfigDir(home), file),
    ),
    opencode: ['opencode.json', 'plugins/sonar-secrets.ts', 'plugins/sonar-sqaa.ts'].map((file) =>
      join(home, '.config', 'opencode', file),
    ),
    pi: ['mcp.json', 'extensions/sonar-secrets.ts', 'extensions/sonar-sqaa.ts'].map((file) =>
      join(home, '.pi', 'agent', file),
    ),
  };
  return files[agent];
}

async function hasExistingConfig(agent: DetectedAgentId): Promise<boolean> {
  for (const file of configFiles(agent)) {
    try {
      const content = await readFile(file, 'utf8');
      if (
        SONAR_MCP.test(content) ||
        hasSonarMcpEntry(file, content) ||
        SONAR_HOOK.test(content) ||
        (agent === 'copilot' && content.includes(COPILOT_PROMPT_SECRETS_MARKER))
      ) {
        return true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
  }
  return false;
}

function hasSonarMcpEntry(file: string, content: string): boolean {
  try {
    if (!file.endsWith('.json') && !file.endsWith('.toml')) return false;
    const config = (file.endsWith('.toml') ? parse(content) : JSON.parse(content)) as unknown;
    if (!config || typeof config !== 'object') return false;
    const settings = config as Record<string, unknown>;
    return ['mcp_servers', 'mcpServers', 'mcp'].some((key) => {
      const servers = settings[key];
      return typeof servers === 'object' && servers !== null && Object.hasOwn(servers, 'sonarqube');
    });
  } catch {
    return false;
  }
}

export async function agentSetupStatus(
  agent: DetectedAgentId,
  state: CliState,
): Promise<AgentSetupStatus> {
  const id = AGENT_INTEGRATION_IDS[agent];
  const onboarding = state.integrations.onboarding?.[id];
  if (onboarding?.status === 'skipped') return 'Skipped';
  const features = state.integrations.installed.find(
    (integration) => integration.integrationId === id,
  )?.features;
  if (state.integrations.agentsWithFeatureOptOuts?.includes(id)) {
    return features?.length ? 'Already configured' : 'Skipped';
  }
  if (features?.length) {
    // An interrupted install may have recorded hooks but not the MCP configuration.
    const recordedMcp = features.some((feature) =>
      feature.resources.some((resource) => resource.id === MCP_CONFIG_RESOURCE_ID),
    );
    return !recordedMcp && (await hasExistingConfig(agent)) ? 'Needs review' : 'Already configured';
  }
  if (
    (Object.hasOwn(state.agents, id) && state.agents[id].configured) ||
    state.agentExtensions.some((extension) => extension.agentId === id)
  ) {
    return 'Already configured';
  }
  return (await hasExistingConfig(agent)) ? 'Needs review' : 'Ready to configure';
}

function setupMessage(agent: DetectedAgentId, status: AgentSetupStatus | 'Configured'): string {
  const label = `${agentDisplayName(agent)}: ${status}`;
  return status === 'Needs review'
    ? `${label}. Inspect the existing configuration before running 'sonar integrate ${agent}'.`
    : label;
}

export async function previewBulkSetup(
  console: Console,
  agents: DetectedAgentId[],
): Promise<boolean> {
  if (!agents.length) return true;
  const state = loadState();
  const statuses = await Promise.all(agents.map((agent) => agentSetupStatus(agent, state)));
  agents.forEach((agent, index) => {
    console.print(setupMessage(agent, statuses[index]));
  });
  return (
    (await console.confirmPrompt('Set up the new coding agents listed above?', false)) === true
  );
}

export async function integrateAllAgents(
  ctx: CommandAuthenticatedInvocationContext,
  agents = detectInstalledAgents(),
): Promise<void> {
  if (!agents.length) {
    ctx.console.info('No supported coding agents detected.');
    return;
  }

  // Queue installs sequentially: they share the same configuration and state lock.
  const failed = await agents.reduce(async (previous, agent) => {
    const earlierFailed = await previous;
    try {
      const outcome = await withAgentInstallLock(async () => {
        const status = await agentSetupStatus(agent, loadState());
        if (status !== 'Ready to configure') return status;

        await AGENT_INTEGRATION_HANDLERS[AGENT_INTEGRATION_IDS[agent]](BULK_SETUP_OPTIONS, ctx);
        return 'Configured';
      });
      ctx.console.print(setupMessage(agent, outcome));
      return earlierFailed;
    } catch (error) {
      const guidance = (await hasExistingConfig(agent))
        ? setupMessage(agent, 'Needs review')
        : `${agentDisplayName(agent)}: Retry setup with 'sonar integrate --all --non-interactive'.`;
      ctx.console.warn(`${guidance} ${(error as Error).message}`);
      return true;
    }
  }, Promise.resolve(false));
  if (failed) throw new CommandFailedError('Some agents could not be configured.');
}
