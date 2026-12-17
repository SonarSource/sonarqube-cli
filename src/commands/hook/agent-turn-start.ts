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
import { tryRunGit } from '@/core/host/git/exec.ts';
import logger from '@/core/observability/logger.ts';
import { openTurnBaseline } from '@/core/vortex/deep-analysis/turn-baseline.ts';

import type { HookCommandResult } from './hook-command-result.ts';
import { readStdinJson } from './stdin.ts';

export async function agentTurnStart(agent: string): Promise<HookCommandResult> {
  let sessionId: string | null = null;
  try {
    const input = await readStdinJson<{ session_id?: unknown; cwd?: unknown }>();
    if (agent !== 'claude') return { agentSessionId: null };
    if (
      typeof input.session_id !== 'string' ||
      !input.session_id.trim() ||
      typeof input.cwd !== 'string' ||
      !input.cwd.trim()
    ) {
      throw new CommandFailedError('Turn start requires a session ID and working directory.');
    }
    sessionId = input.session_id;
    const sha = (await tryRunGit(['rev-parse', '--verify', 'HEAD'], input.cwd))?.trim();
    if (!sha) throw new CommandFailedError('Could not resolve the turn start commit.');
    openTurnBaseline({ agent, session_id: sessionId }, sha);
  } catch (error) {
    logger.debug('Vortex turn baseline was not recorded', error);
    process.stdout.write(
      JSON.stringify({
        systemMessage:
          'Vortex turn baseline was not recorded. Stop analysis will use the upstream merge-base.',
      }) + '\n',
    );
  }
  return { agentSessionId: sessionId };
}
