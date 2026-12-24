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

// UserPromptSubmit callback handler — scans prompt text for secrets before it is sent.
// Replaces the bash/PowerShell logic that was previously embedded in the hook script.

import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { EXIT_CODE_SECRETS_FOUND, SECRETS_CALLER_COMMANDS } from '@/core/config-constants.ts';
import logger from '@/core/observability/logger.ts';

import type { HookCommandResult } from './hook-command-result.ts';
import {
  type HookDependencies,
  MissingDependenciesError,
  resolveAuthAndSecrets,
  runAndEmitTextSecretsScan,
} from './hook-dependencies.ts';
import { readStdinJson } from './stdin.ts';

interface PromptSubmitPayload {
  prompt?: string;
  session_id?: string;
}

function shouldScanPrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  const taskResult =
    trimmed.startsWith('<task-notification>') &&
    trimmed.endsWith('</task-notification>') &&
    !trimmed.includes('<event>') &&
    trimmed.includes('<result>') &&
    trimmed.includes('</result>');
  const subagentHandback =
    /^<agent-message(?: [^>\r\n]*)?>\r?\n\[Subagent hand-back\] /.test(trimmed) &&
    trimmed.endsWith('</agent-message>');
  return !taskResult && !subagentHandback;
}

function denyPrompt(reason: string): void {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }) + '\n');
}

export async function agentPromptSubmit(ctx: CommandInvocationContext): Promise<HookCommandResult> {
  let payload: PromptSubmitPayload;
  try {
    payload = await readStdinJson<PromptSubmitPayload>();
  } catch (err) {
    logger.debug(`UserPromptSubmit: failed to parse stdin — ${(err as Error).message}`);
    return { agentSessionId: null }; // unparseable stdin — allow
  }

  const agentSessionId = payload.session_id ?? null;

  const prompt = payload.prompt;
  if (!prompt || !shouldScanPrompt(prompt)) return { agentSessionId };

  let deps: HookDependencies;
  try {
    deps = await resolveAuthAndSecrets(ctx);
  } catch (err) {
    if (err instanceof MissingDependenciesError) {
      denyPrompt(err.message);
      return { agentSessionId };
    }
    throw err;
  }

  try {
    const exitCode = await runAndEmitTextSecretsScan(
      SECRETS_CALLER_COMMANDS.agentPromptSubmit,
      deps,
      prompt,
      ctx,
    );
    if (exitCode === EXIT_CODE_SECRETS_FOUND) {
      denyPrompt('SonarQube detected secrets in prompt');
    }
  } catch (err) {
    logger.debug(`UserPromptSubmit secrets scan failed: ${(err as Error).message}`);
  }

  return { agentSessionId };
}
