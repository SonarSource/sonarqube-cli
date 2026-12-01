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

import {
  ProcessTimedOutError,
  spawnProcessWithTimeout,
  type SpawnResult,
} from '@/core/process/process.ts';
import { stripAnsi } from '@/core/ui/colors.ts';
import type { Console } from '@/core/ui/console.ts';

const REPOSITORY = 'SonarSource/sonarqube-agent-plugins';
const GIT_URL = `https://github.com/${REPOSITORY}`;
const PI_SOURCE = `git:github.com/${REPOSITORY}`;
const CHECK_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 60_000;
// Codex can wait up to 60 seconds for its remote installed-plugin catalog before falling back locally.
const CODEX_REMOTE_CHECK_TIMEOUT_MS = 75_000;

type PluginStatus = 'installed' | 'missing' | 'unknown';

interface PluginInstaller {
  command: string;
  list: string[];
  install: string[][];
  status: (output: string) => PluginStatus;
}

function jsonStatus(output: string, key: string, codex = false): PluginStatus {
  const parsed: unknown = JSON.parse(output);
  const entries: unknown =
    codex && parsed && typeof parsed === 'object' && 'installed' in parsed
      ? parsed.installed
      : parsed;
  if (!Array.isArray(entries)) return 'unknown';
  if (
    !entries.every(
      (entry: unknown) =>
        entry &&
        typeof entry === 'object' &&
        key in entry &&
        typeof (entry as Record<string, unknown>)[key] === 'string',
    )
  )
    return 'unknown';
  return entries.some(
    (entry: Record<string, string>) =>
      entry[key].split('@')[0] === 'sonarqube' &&
      (key !== 'id' || entry.scope === 'user' || entry.scope === 'managed'),
  )
    ? 'installed'
    : 'missing';
}

function piStatus(output: string): PluginStatus {
  const text = stripAnsi(output);
  if (text.trim() === 'No packages installed.') return 'missing';
  if (!/^(User|Global|Project|Local) packages:/m.test(text)) return 'unknown';
  const userPackages = text.split(/^(?:Project|Local) packages:/m)[0];
  const prefixes = ['git:github.com/', 'https://github.com/', 'git@github.com:'];
  for (const line of userPackages.split('\n')) {
    if (!line.startsWith('  ') || line.startsWith('    ')) continue;
    const source = line.trim().replace(/ \(filtered\)$/, '');
    const prefix = prefixes.find((candidate) => source.startsWith(candidate));
    if (!prefix) continue;
    const repository = source
      .slice(prefix.length)
      .replace(/@[^\s]+$/, '')
      .replace(/\.git$/, '');
    if (repository === REPOSITORY) return 'installed';
  }
  return 'missing';
}

function openCodeStatus(output: string): PluginStatus {
  const text = stripAnsi(output).trim();
  if (text === 'No plugins found') return 'missing';
  const [header, ...lines] = text.split(/\r?\n/);
  if (!/^ID\s+VERSION\s+SOURCE$/.test(header.trim()) || lines.length === 0) return 'unknown';
  const rows = lines.map((line) => line.trim().split(/\s+/));
  if (rows.some((row) => row.length < 3)) return 'unknown';
  return rows.some(([id]) => id === 'sonarqube') ? 'installed' : 'missing';
}

// Devin does not document a JSON list format; preserve installs on unfamiliar output.
function devinStatus(output: string): PluginStatus {
  const text = stripAnsi(output).trim();
  if (/^No plugins installed\.?$/i.test(text)) return 'missing';
  if (/^(?:[-*]\s+)?sonarqube(?:\s|@|$)/m.test(text)) return 'installed';
  return 'unknown';
}

const INSTALLERS: Partial<Record<string, PluginInstaller>> = {
  'claude-code': {
    command: 'claude',
    list: ['plugin', 'list', '--json'],
    install: [['plugin', 'install', 'sonarqube@claude-plugins-official', '--scope', 'user']],
    status: (output) => jsonStatus(output, 'id'),
  },
  codex: {
    command: 'codex',
    list: ['plugin', 'list', '--json'],
    install: [
      ['plugin', 'marketplace', 'add', REPOSITORY],
      ['plugin', 'add', 'sonarqube@sonar'],
    ],
    status: (output) => jsonStatus(output, 'pluginId', true),
  },
  'copilot-cli': {
    command: 'copilot',
    list: ['plugin', 'list', '--json'],
    install: [['plugin', 'install', REPOSITORY]],
    status: (output) => jsonStatus(output, 'name'),
  },
  antigravity: {
    command: 'agy',
    list: ['plugin', 'list', '--json'],
    install: [['plugin', 'install', GIT_URL]],
    status: (output) => jsonStatus(output, 'name'),
  },
  devin: {
    command: 'devin',
    list: ['plugins', 'list'],
    // Keep installation on this machine, like the rest of sonar integrate.
    install: [['plugins', 'install', '--local', '--yes', REPOSITORY]],
    status: devinStatus,
  },
  opencode: {
    command: 'opencode',
    list: ['plugin', 'list'],
    install: [['plugin', 'add', `github:${REPOSITORY}#master`]],
    status: openCodeStatus,
  },
  pi: {
    command: 'pi',
    list: ['list'],
    install: [['install', PI_SOURCE]],
    status: piStatus,
  },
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

type RunAgentCommand = (args: string[], timeout: number) => Promise<SpawnResult>;

async function listAgentPlugins(
  installer: PluginInstaller,
  run: RunAgentCommand,
): Promise<SpawnResult> {
  if (installer.command !== 'codex') return run(installer.list, CHECK_TIMEOUT_MS);
  const local = await run([...installer.list, '--marketplace', 'sonar'], CHECK_TIMEOUT_MS);
  if (local.exitCode === 0 && installedPluginListed(installer, local.stdout)) return local;
  const listed = await run(installer.list, CODEX_REMOTE_CHECK_TIMEOUT_MS);
  if (
    listed.stderr.includes('failed to list remote marketplace plugins') &&
    !installedPluginListed(installer, listed.stdout)
  ) {
    return { ...listed, exitCode: 1 };
  }
  return listed;
}

function installedPluginListed(installer: PluginInstaller, output: string): boolean {
  try {
    return installer.status(output) === 'installed';
  } catch {
    return false;
  }
}

async function resolveInstallCommands(
  integrationId: string,
  installer: PluginInstaller,
  run: RunAgentCommand,
): Promise<string[][] | undefined> {
  if (integrationId !== 'codex') return installer.install;
  const result = await run(['plugin', 'marketplace', 'list', '--json'], CHECK_TIMEOUT_MS);
  const catalog: unknown = result.exitCode === 0 ? JSON.parse(result.stdout) : null;
  if (
    !catalog ||
    typeof catalog !== 'object' ||
    !('marketplaces' in catalog) ||
    !Array.isArray(catalog.marketplaces)
  )
    return undefined;
  const registered = catalog.marketplaces.some(
    (entry: unknown) =>
      entry && typeof entry === 'object' && 'name' in entry && entry.name === 'sonar',
  );
  return registered ? installer.install.slice(1) : installer.install;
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
          integrationId === 'opencode' && args[0] === 'plugin' && args[1] === 'list'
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
    const listed = await listAgentPlugins(installer, run);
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
    const commands = await resolveInstallCommands(integrationId, installer, run);
    if (!commands) {
      warn('Could not check the Codex plugin marketplaces.');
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
    const verified = await listAgentPlugins(installer, run);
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
