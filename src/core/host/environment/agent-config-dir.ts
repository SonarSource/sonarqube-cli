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
import { posix, win32 } from 'node:path';

function configOverride(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveClaudeConfigDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = platform === 'win32' ? win32 : posix;
  const override = configOverride(env.CLAUDE_CONFIG_DIR);
  return override ? path.resolve(override) : path.join(home, '.claude');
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
  return override ? path.resolve(override) : path.join(home, '.pi', 'agent');
}

export function resolveCodexConfigDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = platform === 'win32' ? win32 : posix;
  const override = configOverride(env.CODEX_HOME);
  return override ? path.resolve(override) : path.join(home, '.codex');
}

export function resolveCopilotConfigDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = platform === 'win32' ? win32 : posix;
  const override = configOverride(env.COPILOT_HOME);
  return override ? path.resolve(override) : path.join(home, '.copilot');
}

export function resolveOpenCodeConfigDir(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = platform === 'win32' ? win32 : posix;
  const override = configOverride(env.OPENCODE_CONFIG_DIR);
  return override ? path.resolve(override) : path.join(home, '.config', 'opencode');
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
