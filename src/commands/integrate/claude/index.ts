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

// Integrate command - setup SonarQube integration for Claude Code

import type { CommandAuthenticatedInvocationContext } from '@/core/commands/invocation-context.ts';
import {
  resolveClaudeConfigDir,
  resolveClaudeMcpFile,
} from '@/core/host/environment/agent-config-dir.ts';
import { printAgentNonInteractiveAlternativeHint } from '@/core/ui/components/agent-prompt-hint.ts';

import { finalizeAgentInstall } from '../_common/agent-integrate-postlude.ts';
import { displayAgentIntegratePrelude } from '../_common/agent-integrate-prelude.ts';
import type { IntegrateAgentOptions } from '../_common/types.ts';
import { CLAUDE_INTEGRATION_ID, type ClaudeIntegrationOptions } from './declaration.ts';
import { CLAUDE_MANAGED_HOOKS } from './managed-hooks.ts';

/**
 * Integrate command handler
 */
export async function integrateClaude(
  options: IntegrateAgentOptions,
  ctx: CommandAuthenticatedInvocationContext,
): Promise<void> {
  const { auth, console } = ctx;
  if (!options.nonInteractive) {
    printAgentNonInteractiveAlternativeHint(console, 'sonar integrate claude --non-interactive');
  }

  await displayAgentIntegratePrelude('Claude Code', auth, console);

  await finalizeAgentInstall<ClaudeIntegrationOptions>({
    integrationId: CLAUDE_INTEGRATION_ID,
    managedHooks: CLAUDE_MANAGED_HOOKS,
    attrs: { claudeConfigDir: resolveClaudeConfigDir(), claudeMcpFile: resolveClaudeMcpFile() },
    options,
    auth,
    ctx,
  });
}
