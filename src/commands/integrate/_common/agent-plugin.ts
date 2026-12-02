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

import { CliError, CommandFailedError } from '@/core/commands/command-error.ts';
import {
  type AgentPluginsBundle,
  type AgentPluginsBundleOptions,
  ensureAgentPluginsBundle,
} from '@/core/host/install/agent-plugins.ts';
import { ProcessTimedOutError, spawnProcessWithTimeout } from '@/core/process/process.ts';
import type { Console } from '@/core/ui/console.ts';

import { antigravityPluginInstaller } from '../antigravity/plugin-installer.ts';
import { claudePluginInstaller } from '../claude/plugin-installer.ts';
import { codexPluginInstaller } from '../codex/plugin-installer.ts';
import { copilotPluginInstaller } from '../copilot/plugin-installer.ts';
import { ensureCursorPlugin, inspectCursorPlugin } from '../cursor/plugin-installer.ts';
import { devinPluginInstaller } from '../devin/plugin-installer.ts';
import { openCodePluginInstaller } from '../opencode/plugin-installer.ts';
import { piPluginInstaller } from '../pi/plugin-installer.ts';
import {
  type BundleInstaller,
  CHECK_TIMEOUT_MS,
  type PluginInstaller,
  type RunAgentCommand,
} from './agent-plugin-types.ts';

const INSTALL_TIMEOUT_MS = 60_000;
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
  return installer
    ? [
        'Install manually:',
        ...installer.install.map((args) => `${installer.command} ${args.join(' ')}`),
      ]
    : [];
}

type RemovalTarget = { command: string; args: string[]; cleanup: string[][] };
type RemovalInspection = RemovalTarget | null | string | undefined;

function removalTarget(integrationId: string, output: string): RemovalInspection {
  const installer = INSTALLERS[integrationId];
  if (!installer) return undefined;
  const status = installer.status(output);
  if (status === 'missing') return null;
  if (status !== 'installed') return undefined;
  const args = installer.removalArgs(output);
  if (!args)
    return 'SonarQube plugin is installed but could not be identified for removal; it has been left unchanged.';
  return Array.isArray(args)
    ? {
        command: installer.command,
        args,
        cleanup: installer.bundle?.cleanupAfterRemoval(output) ?? [],
      }
    : args.reason;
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
          env: { NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' },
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
      return `${installer.command} plugin check timed out; SonarQube plugin was left unchanged.`;
    }
    return undefined;
  }
}

export async function inspectAgentPlugin(
  integrationId: string,
  targetRoot: string,
): Promise<(() => Promise<void>) | null | string | undefined> {
  if (integrationId === 'cursor') return inspectCursorPlugin(targetRoot);
  const target = await inspectRemoval(integrationId, targetRoot, true);
  if (!target || typeof target === 'string') return target;
  return async () => {
    const current = await inspectRemoval(integrationId, targetRoot);
    if (
      !current ||
      typeof current === 'string' ||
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
          env: { NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' },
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
      for (const cleanupArgs of target.cleanup) {
        const cleanup = await spawnProcessWithTimeout(
          target.command,
          cleanupArgs,
          { cwd: homedir(), stdin: 'ignore', killProcessTree: true, env: { NO_COLOR: '1' } },
          INSTALL_TIMEOUT_MS,
          'Plugin removal timed out',
        );
        if (cleanup.exitCode !== 0) {
          throw new CommandFailedError(
            `Removed the SonarQube plugin, but ${target.command} could not unregister its marketplace.`,
            { remediationHint: `Run \`${target.command} ${cleanupArgs.join(' ')}\`.` },
          );
        }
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
    if (!verified || typeof verified === 'string') break;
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

export interface EnsureAgentPluginDeps {
  run?: RunAgentCommand;
  ensureBundle?: (options: AgentPluginsBundleOptions) => Promise<AgentPluginsBundle>;
}

/**
 * Install the SonarQube plugin, from the CLI's pinned bundle where the agent supports it. A copy
 * the user installed from another source is left to the agent.
 */
export async function ensureAgentPlugin(
  integrationId: string,
  installRoot: string,
  console: Console,
  deps: EnsureAgentPluginDeps = {},
): Promise<boolean | string> {
  if (integrationId === 'cursor')
    return ensureCursorPlugin(installRoot, console, deps.ensureBundle);
  const installer = INSTALLERS[integrationId];
  if (!installer) return false;
  const spawnAgent = (args: string[], timeout: number) =>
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
        env: { NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' },
      },
      timeout,
      `"${installer.command} ${args.join(' ')}" timed out after ${timeout / 1000}s.`,
    );
  const run = deps.run ?? spawnAgent;
  let failureReason = '';
  const warn = (reason: string): void => {
    failureReason = reason;
    console.warn(`SonarQube plugin could not be installed: ${reason}`);
  };
  try {
    const listed = await (installer.listPlugins?.(run) ?? run(installer.list, CHECK_TIMEOUT_MS));
    if (listed.exitCode !== 0) {
      warn(
        `Could not list plugins with ${installer.command}. Check its version, sign-in, and network access.`,
      );
      return failureReason;
    }
    const status = installer.status(listed.stdout);
    if (status === 'unknown') {
      warn(`Could not recognize the plugin list from ${installer.command}.`);
      return failureReason;
    }
    if (installer.bundle) {
      const outcome = await ensureFromBundle(
        installer,
        installer.bundle,
        status === 'installed' ? listed.stdout : undefined,
        run,
        console,
        deps.ensureBundle ?? ensureAgentPluginsBundle,
      );
      if (outcome !== true) warn(outcome);
      return outcome === true ? true : failureReason;
    }
    if (status === 'installed') {
      console.text('     SonarQube plugin already installed');
      return true;
    }
    const commands = installer.resolveInstallCommands
      ? await installer.resolveInstallCommands(run)
      : installer.install;
    if (!commands) {
      warn(`Could not check ${installer.command} plugin marketplaces.`);
      return failureReason;
    }
    for (const args of commands) {
      const result = await run(args, INSTALL_TIMEOUT_MS);
      if (result.exitCode !== 0) {
        warn(
          `${installer.command} could not install the plugin. Check authentication or confirmation by running it manually.`,
        );
        return failureReason;
      }
    }
    // Some installers exit successfully after a declined prompt.
    const verified = await (installer.listPlugins?.(run) ?? run(installer.list, CHECK_TIMEOUT_MS));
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

/** Returns true on success, otherwise the failure reason. */
async function ensureFromBundle(
  installer: PluginInstaller,
  bundleInstaller: BundleInstaller,
  installedList: string | undefined,
  run: RunAgentCommand,
  console: Console,
  ensureBundle: (options: AgentPluginsBundleOptions) => Promise<AgentPluginsBundle>,
): Promise<true | string> {
  const owned =
    installedList === undefined ? undefined : bundleInstaller.ownedVersion(installedList);
  if (installedList !== undefined && owned === undefined) {
    console.text(
      `     SonarQube plugin already installed from another source; ${installer.command} keeps it updated`,
    );
    return true;
  }
  let bundle: AgentPluginsBundle;
  try {
    bundle = await ensureBundle({ console });
  } catch (error) {
    return error instanceof CliError ? error.message : 'Could not prepare the SonarQube plugin.';
  }
  if (owned === bundle.releaseVersion) {
    console.text('     SonarQube plugin already installed');
    return true;
  }
  const commands =
    owned === undefined
      ? await bundleInstaller.install(bundle, run)
      : bundleInstaller.refresh(bundle);
  for (const args of commands) {
    const result = await run(args, INSTALL_TIMEOUT_MS);
    if (result.exitCode !== 0) {
      return `${installer.command} could not ${owned === undefined ? 'install' : 'update'} the plugin. Run \`${installer.command} ${args.join(' ')}\` to see the agent's error.`;
    }
  }
  const verified = await (installer.listPlugins?.(run) ?? run(installer.list, CHECK_TIMEOUT_MS));
  if (
    verified.exitCode !== 0 ||
    bundleInstaller.ownedVersion(verified.stdout) !== bundle.releaseVersion
  ) {
    return 'Installation could not be verified; the installer may require confirmation.';
  }
  console.text(
    owned === undefined
      ? '     SonarQube plugin installed. Restart your agent session to load its skills.'
      : `     SonarQube plugin updated to ${bundle.releaseVersion}. Restart your agent session to load it.`,
  );
  return true;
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
