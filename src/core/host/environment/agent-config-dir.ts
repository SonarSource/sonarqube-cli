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

import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, posix, win32 } from 'node:path';

import type { Console } from '@/core/ui/console.ts';

export const AGENT_CONFIG_ENV_VARS = [
  'CLAUDE_CONFIG_DIR',
  'PI_CODING_AGENT_DIR',
  'CODEX_HOME',
  'COPILOT_HOME',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG',
] as const;

export type AgentConfigEnvVar = (typeof AGENT_CONFIG_ENV_VARS)[number];

export interface AgentConfigEnvSpec {
  envVar: AgentConfigEnvVar;
  kind: 'directory' | 'file';
}

const INTEGRATION_CONFIG_ENV_SPECS: Partial<Record<string, readonly AgentConfigEnvSpec[]>> = {
  'claude-code': [{ envVar: 'CLAUDE_CONFIG_DIR', kind: 'directory' }],
  pi: [{ envVar: 'PI_CODING_AGENT_DIR', kind: 'directory' }],
  codex: [{ envVar: 'CODEX_HOME', kind: 'directory' }],
  'copilot-cli': [{ envVar: 'COPILOT_HOME', kind: 'directory' }],
  opencode: [
    { envVar: 'OPENCODE_CONFIG_DIR', kind: 'directory' },
    { envVar: 'OPENCODE_CONFIG', kind: 'file' },
  ],
};

function configOverride(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function resolveEnvPath(
  value: string | undefined,
  home: string,
  defaultSegments: readonly string[],
  platform: NodeJS.Platform,
): string {
  const path = platform === 'win32' ? win32 : posix;
  const override = configOverride(value);
  return override ? path.resolve(override) : path.join(home, ...defaultSegments);
}

export function resolveClaudeConfigDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return resolveEnvPath(env.CLAUDE_CONFIG_DIR, home, ['.claude'], platform);
}

export function resolveClaudeMcpFile(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = platform === 'win32' ? win32 : posix;
  return configOverride(env.CLAUDE_CONFIG_DIR)
    ? path.join(resolveClaudeConfigDir(home, env, platform), '.claude.json')
    : path.join(home, '.claude.json');
}

export function resolvePiConfigDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = platform === 'win32' ? win32 : posix;
  const override = configOverride(env.PI_CODING_AGENT_DIR);
  if (override === '~') return home;
  if (override?.startsWith('~/') || (platform === 'win32' && override?.startsWith('~\\'))) {
    return path.join(home, override.slice(2));
  }
  return resolveEnvPath(override, home, ['.pi', 'agent'], platform);
}

export function resolveCodexConfigDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return resolveEnvPath(env.CODEX_HOME, home, ['.codex'], platform);
}

export function resolveCopilotConfigDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return resolveEnvPath(env.COPILOT_HOME, home, ['.copilot'], platform);
}

export function resolveOpenCodeConfigDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return resolveEnvPath(env.OPENCODE_CONFIG_DIR, home, ['.config', 'opencode'], platform);
}

export function resolveOpenCodeMcpFile(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = platform === 'win32' ? win32 : posix;
  const override = configOverride(env.OPENCODE_CONFIG);
  return override
    ? path.resolve(override)
    : path.join(resolveOpenCodeConfigDir(home, env, platform), 'opencode.json');
}

const ENV_VAR_RESOLVERS: Record<
  AgentConfigEnvVar,
  (home: string | undefined, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string
> = {
  CLAUDE_CONFIG_DIR: resolveClaudeConfigDir,
  PI_CODING_AGENT_DIR: resolvePiConfigDir,
  CODEX_HOME: resolveCodexConfigDir,
  COPILOT_HOME: resolveCopilotConfigDir,
  OPENCODE_CONFIG_DIR: resolveOpenCodeConfigDir,
  OPENCODE_CONFIG: resolveOpenCodeMcpFile,
};

/**
 * Normalizes overrides with each agent's path rules so child CLIs spawned in
 * another `cwd` use the same configuration directory.
 */
export function resolveAgentConfigEnvOverrides(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): NodeJS.ProcessEnv {
  const overrides: NodeJS.ProcessEnv = {};
  for (const key of AGENT_CONFIG_ENV_VARS) {
    const override = configOverride(env[key]);
    if (override) {
      overrides[key] = ENV_VAR_RESOLVERS[key](home, env, platform);
    }
  }
  return overrides;
}

function findNonDirectoryAncestor(targetPath: string): string | undefined {
  let current = dirname(targetPath);
  let parent = dirname(current);
  while (current !== parent) {
    if (existsSync(current)) {
      return statSync(current).isDirectory() ? undefined : current;
    }
    current = parent;
    parent = dirname(current);
  }
  return undefined;
}

export function findInvalidAgentConfigEnvWarning(
  spec: AgentConfigEnvSpec,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const override = configOverride(env[spec.envVar]);
  if (!override) return undefined;
  if (
    spec.envVar !== 'PI_CODING_AGENT_DIR' &&
    (override === '~' || override.startsWith('~/') || override.startsWith('~\\'))
  ) {
    return `${spec.envVar} is set to "${override}" with a literal "~", which is treated as a relative path rather than your home directory. Expand it to an absolute path or unset ${spec.envVar}.`;
  }
  const resolved = ENV_VAR_RESOLVERS[spec.envVar](undefined, env, process.platform);
  if (existsSync(resolved)) {
    const isDir = statSync(resolved).isDirectory();
    if (spec.kind === 'directory' && !isDir) {
      return `${spec.envVar} points to a file instead of a directory (${resolved}). Fix or unset ${spec.envVar}.`;
    }
    if (spec.kind === 'file' && isDir) {
      return `${spec.envVar} points to a directory instead of a file (${resolved}). Fix or unset ${spec.envVar}.`;
    }
    return undefined;
  }
  const badAncestor = findNonDirectoryAncestor(resolved);
  if (badAncestor) {
    return `${spec.envVar} points to an invalid path (${resolved}) because "${badAncestor}" is not a directory. Fix or unset ${spec.envVar}.`;
  }
  return undefined;
}

export function warnInvalidAgentConfigEnv(
  integrationId: string,
  console: Console,
  env: NodeJS.ProcessEnv = process.env,
): void {
  for (const spec of INTEGRATION_CONFIG_ENV_SPECS[integrationId] ?? []) {
    const warning = findInvalidAgentConfigEnvWarning(spec, env);
    if (warning) {
      console.warn(warning);
    }
  }
}
