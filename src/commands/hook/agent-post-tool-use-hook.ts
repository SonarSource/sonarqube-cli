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

import type { SqaaTelemetryCallerCommand } from '@/commands/analyze/sqaa-analysis-telemetry.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import logger from '@/core/observability/logger.ts';

import type { HookCommandResult } from './hook-command-result.ts';
import { analyzeEditedSqaaFile, analyzeEditedSqaaFiles } from './sqaa-edited-file.ts';
import { readStdinJson } from './stdin.ts';
import { resolveVortexUnavailableHookNotice } from './vortex-unavailable-hook-notice.ts';

interface PostToolUsePayload {
  tool?: string;
  filePath?: string;
  filePaths?: string[];
  sessionID?: string;
}

interface PostToolUseResult {
  context?: string;
}

interface PostToolUseHookOptions {
  callerCommand: SqaaTelemetryCallerCommand;
  logPrefix: string;
  /** The agent's tools that change files. */
  tools: ReadonlySet<string>;
}

function writeResult(result: PostToolUseResult): void {
  process.stdout.write(JSON.stringify(result) + '\n');
}

export function createPostToolUseHook(
  options: PostToolUseHookOptions,
): (ctx: CommandInvocationContext) => Promise<HookCommandResult> {
  return async (ctx) => {
    let payload: PostToolUsePayload;
    try {
      payload = await readStdinJson<PostToolUsePayload>();
    } catch {
      writeResult({});
      return { agentSessionId: null };
    }

    const agentSessionId = payload.sessionID ?? null;
    const filePaths = (
      Array.isArray(payload.filePaths) ? payload.filePaths : [payload.filePath]
    ).filter((path): path is string => typeof path === 'string' && path !== '');

    if (!options.tools.has(payload.tool ?? '') || filePaths.length === 0) {
      writeResult({});
      return { agentSessionId };
    }

    try {
      const analyze =
        filePaths.length === 1
          ? analyzeEditedSqaaFile(filePaths[0], ctx, options.callerCommand, payload.sessionID)
          : analyzeEditedSqaaFiles(filePaths, ctx, options.callerCommand, payload.sessionID);
      const result = await analyze;
      let context: string | undefined;
      if (result?.kind === 'forbidden') {
        context = await resolveVortexUnavailableHookNotice(result.connection);
      } else {
        // The OpenCode and Pi plugins already tell the agent to report the context to the user.
        context = result?.kind === 'notice' ? result.message : result?.context;
      }
      writeResult(context === undefined ? {} : { context });
    } catch (err) {
      logger.debug(`${options.logPrefix} failed: ${(err as Error).message}`);
      writeResult({});
    }
    return { agentSessionId };
  };
}
