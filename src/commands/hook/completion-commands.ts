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

import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import type { SonarCommand } from '@/core/commands/sonar-command.ts';

import { agentStop } from './agent-stop/index.ts';
import { agentTurnStart } from './agent-turn-start.ts';
import type { HookCommandResult } from './hook-command-result.ts';

type HookHandler = (
  ctx: CommandInvocationContext,
  options: { agent: string },
) => Promise<HookCommandResult>;

export function registerCompletionCommands(
  hookCommand: SonarCommand,
  handle: (
    run: HookHandler,
  ) => (ctx: CommandInvocationContext, options: { agent: string }) => Promise<void>,
): void {
  hookCommand
    .command('agent-stop')
    .description('Run deep Vortex analysis before an agent finishes')
    .requiredOption(
      '--agent <agent>',
      'Agent whose hook input and output format to use (claude|codex|copilot|cursor|devin|opencode|pi)',
    )
    .anonymousAction(handle((ctx, options) => agentStop(ctx, options.agent)));
  hookCommand
    .command('agent-turn-start')
    .description('Record the Git baseline at the start of an agent turn')
    .requiredOption('--agent <agent>', 'Agent whose turn-start input to use (claude)')
    .anonymousAction(handle((_ctx, options) => agentTurnStart(options.agent)));
}
