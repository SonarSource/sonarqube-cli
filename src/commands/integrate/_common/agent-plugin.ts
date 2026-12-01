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
import { ProcessTimedOutError, spawnProcessWithTimeout } from '@/core/process/process.ts';
import type { Console } from '@/core/ui/console.ts';

import { antigravityPluginInstaller } from '../antigravity/plugin-installer.ts';
import { claudePluginInstaller } from '../claude/plugin-installer.ts';
import { codexPluginInstaller } from '../codex/plugin-installer.ts';
import { copilotPluginInstaller } from '../copilot/plugin-installer.ts';
import { devinPluginInstaller } from '../devin/plugin-installer.ts';
import { openCodePluginInstaller } from '../opencode/plugin-installer.ts';
import { piPluginInstaller } from '../pi/plugin-installer.ts';
import { CHECK_TIMEOUT_MS, type PluginInstaller } from './agent-plugin-types.ts';

const INSTALL_TIMEOUT_MS = 60_000;
const CODEX_REMOVAL_CHECK_TIMEOUT_MS = 75_000;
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

type RemovalTarget = { command: string; args: string[] };

function identifierKey(integrationId: string): string {
  if (integrationId === 'claude-code') return 'id';
  if (integrationId === 'codex') return 'pluginId';
  return 'name';
}

function jsonRemovalTarget(
  integrationId: string,
  command: string,
  output: string,
): RemovalTarget | undefined {
  const parsed: unknown = JSON.parse(output);
  let entries: unknown = parsed;
  if (integrationId === 'codex' && parsed && typeof parsed === 'object' && 'installed' in parsed)
    entries = parsed.installed;
  if (!Array.isArray(entries)) return undefined;
  const matches = entries.filter((entry: unknown): entry is Record<string, unknown> => {
    if (!entry || typeof entry !== 'object') return false;
    const row = entry as Record<string, unknown>;
    const name = row[identifierKey(integrationId)];
    return typeof name === 'string' && name.split('@')[0] === 'sonarqube';
  });
  if (matches.length !== 1) return undefined;
  const entry = matches[0];
  return jsonRemovalSelector(integrationId, command, entry);
}

function jsonRemovalSelector(
  integrationId: string,
  command: string,
  entry: Record<string, unknown>,
): RemovalTarget | undefined {
  if (integrationId === 'claude-code') {
    if (
      entry.scope !== 'user' ||
      typeof entry.id !== 'string' ||
      !/^sonarqube@[a-zA-Z0-9._-]+$/.test(entry.id)
    )
      return undefined;
    return {
      command,
      args: ['plugin', 'uninstall', entry.id, '--scope', 'user'],
    };
  }
  if (integrationId === 'codex') {
    if (typeof entry.pluginId !== 'string' || !/^sonarqube@[a-zA-Z0-9._-]+$/.test(entry.pluginId))
      return undefined;
    return { command, args: ['plugin', 'remove', entry.pluginId] };
  }
  if (entry.source !== 'installed' || typeof entry.marketplace !== 'string') return undefined;
  const selector = entry.marketplace ? `sonarqube@${entry.marketplace}` : 'sonarqube';
  if (!/^sonarqube(?:@[a-zA-Z0-9._-]+)?$/.test(selector)) return undefined;
  return { command, args: ['plugin', 'uninstall', selector] };
}

function opencodeRemovalTarget(command: string, output: string): RemovalTarget | undefined {
  const matches = output
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(([id]) => id === 'sonarqube');
  if (matches.length !== 1 || matches[0][2] !== 'github:SonarSource/sonarqube-agent-plugins#master')
    return undefined;
  return { command, args: ['plugin', 'remove', matches[0][2]] };
}

function piRemovalTarget(command: string, output: string): RemovalTarget | undefined {
  const section = output.split(/^(?:Project|Local) packages:/m)[0];
  const lines = section.split(/\r?\n/).filter((line) => /^ {2}\S/.test(line));
  const matches = lines
    .map((line) => line.trim().replace(/ \(filtered\)$/, ''))
    .filter((line) =>
      /^git:github\.com\/SonarSource\/sonarqube-agent-plugins(?:@[^\s]+)?$/.test(line),
    );
  if (matches.length !== 1) return undefined;
  return { command, args: ['remove', matches[0]] };
}

function removalTarget(integrationId: string, output: string): RemovalTarget | null | undefined {
  const installer = INSTALLERS[integrationId];
  if (!installer) return undefined;
  const status = installer.status(output);
  if (status === 'missing') return null;
  if (status !== 'installed') return undefined;
  if (['claude-code', 'codex', 'copilot-cli'].includes(integrationId)) {
    return jsonRemovalTarget(integrationId, installer.command, output);
  }
  if (integrationId === 'antigravity')
    return { command: installer.command, args: ['plugin', 'uninstall', 'sonarqube'] };
  if (integrationId === 'devin')
    return { command: installer.command, args: ['plugins', 'remove', 'sonarqube', '--local'] };
  if (integrationId === 'opencode') return opencodeRemovalTarget(installer.command, output);
  if (integrationId === 'pi') return piRemovalTarget(installer.command, output);
  return undefined;
}

async function inspectRemoval(
  integrationId: string,
  _targetRoot: string,
): Promise<RemovalTarget | null | undefined> {
  const installer = INSTALLERS[integrationId];
  if (!installer) return undefined;
  try {
    const result = await spawnProcessWithTimeout(
      installer.command,
      installer.list,
      {
        cwd: installer.listFromWorkspace ? process.cwd() : homedir(),
        stdin: 'ignore',
        killProcessTree: true,
        env: { NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' },
      },
      integrationId === 'codex' ? CODEX_REMOVAL_CHECK_TIMEOUT_MS : CHECK_TIMEOUT_MS,
      'Plugin list timed out',
    );
    if (
      result.exitCode !== 0 ||
      (integrationId === 'codex' &&
        result.stderr.includes('failed to list remote marketplace plugins'))
    )
      return undefined;
    return removalTarget(integrationId, result.stdout);
  } catch {
    return undefined;
  }
}

export async function inspectAgentPlugin(
  integrationId: string,
  targetRoot: string,
): Promise<boolean | undefined> {
  const target = await inspectRemoval(integrationId, targetRoot);
  return target === undefined ? undefined : target !== null;
}

export async function removeAgentPlugin(integrationId: string, targetRoot: string): Promise<void> {
  const target = await inspectRemoval(integrationId, targetRoot);
  if (target === null) return;
  if (!target)
    throw new CommandFailedError(
      'Cannot safely identify the installed SonarQube plugin. Remove it using the agent’s plugin manager.',
    );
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
    if (result.exitCode !== 0)
      throw new CommandFailedError(
        `Could not remove the SonarQube plugin with ${target.command}. Remove it using the agent’s plugin manager.`,
      );
    const verified = await inspectRemoval(integrationId, targetRoot);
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
        env: { NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' },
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
    const listed = await (installer.listPlugins?.(run) ?? run(installer.list, CHECK_TIMEOUT_MS));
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

function reportPluginError(error: unknown, command: string, warn: (reason: string) => void): void {
  if (error instanceof ProcessTimedOutError) {
    warn(error.message);
  } else if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
    warn(`'${command}' command not found on PATH.`);
  } else {
    warn(`Could not check or install the plugin with ${command}.`);
  }
}
