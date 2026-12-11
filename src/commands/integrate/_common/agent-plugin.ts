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

import { homedir } from 'node:os';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import type { InspectInstalledContext } from '@/core/framework/features/types.ts';
import {
  resolveClaudeConfigDir,
  resolveCodexConfigDir,
  resolveCopilotConfigDir,
  resolveOpenCodeConfigDir,
  resolveOpenCodeMcpFile,
  resolvePiConfigDir,
} from '@/core/host/environment/agent-config-dir.ts';
import { ProcessTimedOutError, spawnProcessWithTimeout } from '@/core/process/process.ts';
import type { Console } from '@/core/ui/console.ts';

import { antigravityPluginInstaller } from '../antigravity/plugin-installer.ts';
import { claudePluginInstaller } from '../claude/plugin-installer.ts';
import { codexPluginInstaller } from '../codex/plugin-installer.ts';
import { copilotPluginInstaller } from '../copilot/plugin-installer.ts';
import { devinPluginInstaller } from '../devin/plugin-installer.ts';
import { openCodePluginInstaller } from '../opencode/plugin-installer.ts';
import { piPluginInstaller } from '../pi/plugin-installer.ts';
import {
  CHECK_TIMEOUT_MS,
  INSTALL_TIMEOUT_MS,
  type PluginInstaller,
} from './agent-plugin-types.ts';

const OPENCODE_REMOVAL_CHECK_ATTEMPTS = 6;
const OPENCODE_REMOVAL_CHECK_DELAY_MS = 500;
const INSTALLERS: Partial<Record<string, PluginInstaller>> = {
  'claude-code': claudePluginInstaller,
  codex: codexPluginInstaller,
  'copilot-cli': copilotPluginInstaller,
  antigravity: antigravityPluginInstaller,
  devin: devinPluginInstaller,
  opencode: openCodePluginInstaller,
  pi: piPluginInstaller,
};

export function agentPluginManualInstructions(integrationId: string): string[] {
  if (integrationId === 'cursor') return ['In Cursor, run:', '/add-plugin sonarqube'];
  const installer = INSTALLERS[integrationId];
  if (!installer) return [];
  return [
    'Install manually:',
    ...(installer.manualInstructions ??
      installer.install.map((args) => `${installer.command} ${args.join(' ')}`)),
  ];
}

function pluginProcessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' };
  if (process.env.CLAUDE_CONFIG_DIR?.trim()) {
    env.CLAUDE_CONFIG_DIR = resolveClaudeConfigDir();
  }
  if (process.env.PI_CODING_AGENT_DIR?.trim()) {
    env.PI_CODING_AGENT_DIR = resolvePiConfigDir();
  }
  if (process.env.CODEX_HOME?.trim()) {
    env.CODEX_HOME = resolveCodexConfigDir();
  }
  if (process.env.COPILOT_HOME?.trim()) {
    env.COPILOT_HOME = resolveCopilotConfigDir();
  }
  if (process.env.OPENCODE_CONFIG_DIR?.trim()) {
    env.OPENCODE_CONFIG_DIR = resolveOpenCodeConfigDir();
  }
  if (process.env.OPENCODE_CONFIG?.trim()) {
    env.OPENCODE_CONFIG = resolveOpenCodeMcpFile();
  }
  return env;
}

type RemovalTarget = { command: string; args: string[] };
/** `incomplete` means the check ran out of time; `undefined` means it failed. */
type RemovalInspection = RemovalTarget | null | string | { incomplete: string } | undefined;

function removalTarget(integrationId: string, output: string): RemovalInspection {
  const installer = INSTALLERS[integrationId];
  if (!installer) return undefined;
  const status = installer.status(output);
  if (status === 'missing') return null;
  if (status !== 'installed') return undefined;
  const args = installer.removalArgs(output);
  if (!args)
    return 'SonarQube plugin is installed but could not be identified for removal; it has been left unchanged.';
  return Array.isArray(args) ? { command: installer.command, args } : args.reason;
}

async function inspectRemoval(
  integrationId: string,
  _targetRoot: string,
  interactive = false,
): Promise<RemovalInspection> {
  const installer = INSTALLERS[integrationId];
  if (!installer) return undefined;
  try {
    const run = (args: string[], timeout: number) =>
      spawnProcessWithTimeout(
        installer.command,
        args,
        {
          cwd: installer.listFromWorkspace ? process.cwd() : homedir(),
          stdin: 'ignore',
          killProcessTree: true,
          env: pluginProcessEnv(),
        },
        timeout,
        'Plugin list timed out',
      );
    const checkTimeout = interactive
      ? (installer.removalCheckTimeoutMs ?? CHECK_TIMEOUT_MS)
      : CHECK_TIMEOUT_MS;
    const result = installer.listPluginsForRemoval
      ? await installer.listPluginsForRemoval(run, interactive)
      : await run(installer.list, checkTimeout);
    if (result.exitCode !== 0) return undefined;
    return removalTarget(integrationId, result.stdout);
  } catch (error) {
    if (error instanceof ProcessTimedOutError) {
      return {
        incomplete: `${installer.command} plugin check timed out; SonarQube plugin was left unchanged.`,
      };
    }
    return undefined;
  }
}

export async function inspectAgentPlugin(
  integrationId: string,
  targetRoot: string,
  context?: InspectInstalledContext,
): Promise<(() => Promise<void>) | null | string | undefined> {
  const target = await inspectRemoval(integrationId, targetRoot, true);
  const installer = INSTALLERS[integrationId];
  const unconfirmed =
    target === undefined || (typeof target === 'object' && !!target && 'incomplete' in target);
  if (unconfirmed && context?.recorded && installer?.manualRemoval) {
    // Offer removal of a recorded plugin anyway: the CLI forgets it and lists the manual steps.
    const { console } = context;
    const steps = installer.manualRemoval;
    return () => {
      console.warn(
        `Could not confirm the SonarQube plugin with ${installer.command} in time. Remove it manually:\n${steps.join('\n')}`,
      );
      return Promise.resolve();
    };
  }
  if (target && typeof target === 'object' && 'incomplete' in target) return target.incomplete;
  if (!target || typeof target === 'string') return target;
  return async () => {
    const current = await inspectRemoval(integrationId, targetRoot);
    if (
      !current ||
      typeof current === 'string' ||
      'incomplete' in current ||
      current.command !== target.command ||
      JSON.stringify(current.args) !== JSON.stringify(target.args)
    ) {
      throw new CommandFailedError(
        'The installed SonarQube plugin changed or could not be identified. Check the agent’s plugin manager.',
      );
    }
    try {
      const result = await spawnProcessWithTimeout(
        target.command,
        target.args,
        {
          cwd: homedir(),
          stdin: 'ignore',
          killProcessTree: true,
          env: pluginProcessEnv(),
        },
        INSTALL_TIMEOUT_MS,
        'Plugin removal timed out',
      );
      if (result.exitCode !== 0) {
        const args = target.args.map((arg) => (arg.includes('#') ? `'${arg}'` : arg)).join(' ');
        throw new CommandFailedError(
          `Could not remove the SonarQube plugin with ${target.command}.`,
          { remediationHint: `Run \`${target.command} ${args}\` to see the agent's error.` },
        );
      }
      const verified = await verifyRemoval(integrationId, targetRoot, target);
      if (verified !== null)
        throw new CommandFailedError(
          'Plugin removal could not be verified. Check the agent’s plugin manager.',
        );
    } catch (error) {
      if (error instanceof CommandFailedError) throw error;
      throw new CommandFailedError(
        'Could not remove the SonarQube plugin. Check the agent’s plugin manager.',
      );
    }
  };
}

async function verifyRemoval(
  integrationId: string,
  targetRoot: string,
  target: RemovalTarget,
): Promise<RemovalInspection> {
  let verified = await inspectRemoval(integrationId, targetRoot);
  if (integrationId !== 'opencode') return verified;
  // OpenCode reloads its running plugin service asynchronously after configuration changes.
  for (let attempt = 1; attempt < OPENCODE_REMOVAL_CHECK_ATTEMPTS; attempt++) {
    if (!verified || typeof verified === 'string' || 'incomplete' in verified) break;
    if (
      verified.command !== target.command ||
      JSON.stringify(verified.args) !== JSON.stringify(target.args)
    )
      break;
    await new Promise<void>((resolve) => setTimeout(resolve, OPENCODE_REMOVAL_CHECK_DELAY_MS)); // NOSONAR: retries must wait for the service to reload.
    verified = await inspectRemoval(integrationId, targetRoot); // NOSONAR: each retry follows the previous result.
  }
  return verified;
}

/** Plugin ownership stays with the agent; the CLI only owns its existing MCP entry and hooks. */
export async function ensureAgentPlugin(
  integrationId: string,
  installRoot: string,
  console: Console,
): Promise<boolean | string> {
  if (integrationId === 'cursor') {
    console.note(agentPluginManualInstructions(integrationId), 'Plugin setup remaining');
    return false;
  }
  const installer = INSTALLERS[integrationId];
  if (!installer) return false;
  const run = (args: string[], timeout: number) =>
    spawnProcessWithTimeout(
      installer.command,
      args,
      {
        cwd:
          installer.listFromWorkspace && args[0] === 'plugin' && args[1] === 'list'
            ? process.cwd()
            : installRoot,
        stdin: 'ignore',
        killProcessTree: true,
        env: pluginProcessEnv(),
      },
      timeout,
      `"${installer.command} ${args.join(' ')}" timed out after ${timeout / 1000}s.`,
    );
  let failureReason = '';
  const warn = (reason: string): void => {
    failureReason = reason;
    console.warn(`SonarQube plugin could not be installed: ${reason}`);
  };
  try {
    if (installer.ensureInstalled) {
      const outcome = await installer.ensureInstalled(run);
      if (outcome === 'already-installed') {
        console.text('     SonarQube plugin already installed');
        return true;
      }
      if (outcome === 'installed') {
        console.text(
          '     SonarQube plugin installed. Restart your agent session to load its skills.',
        );
        return true;
      }
      warn(outcome.reason);
      return failureReason;
    }
    const listed = await run(installer.list, CHECK_TIMEOUT_MS);
    if (listed.exitCode !== 0) {
      warn(
        `Could not list plugins with ${installer.command}. Check its version, sign-in, and network access.`,
      );
      return failureReason;
    }
    const status = installer.status(listed.stdout);
    if (status === 'installed') {
      console.text('     SonarQube plugin already installed');
      return true;
    }
    if (status === 'unknown') {
      warn(`Could not recognize the plugin list from ${installer.command}.`);
      return failureReason;
    }
    for (const args of installer.install) {
      const result = await run(args, INSTALL_TIMEOUT_MS);
      if (result.exitCode !== 0) {
        warn(
          `${installer.command} could not install the plugin. Check authentication or confirmation by running it manually.`,
        );
        return failureReason;
      }
    }
    // Some installers exit successfully after a declined prompt.
    const verified = await run(installer.list, CHECK_TIMEOUT_MS);
    if (verified.exitCode !== 0 || installer.status(verified.stdout) !== 'installed') {
      warn('Installation could not be verified; the installer may require confirmation.');
      return failureReason;
    }
    console.text('     SonarQube plugin installed. Restart your agent session to load its skills.');
    return true;
  } catch (error) {
    reportPluginError(error, installer.command, warn);
    return failureReason;
  }
}

function reportPluginError(error: unknown, command: string, warn: (reason: string) => void): void {
  if (error instanceof ProcessTimedOutError) {
    warn(error.message);
  } else if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
    warn(`'${command}' command not found on PATH.`);
  } else {
    warn(`Could not check or install the plugin with ${command}.`);
  }
}
