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

// PostToolUse callback handler for Codex — runs git change-set SQAA after apply_patch.

import {
  recordSqaaAnalysisTelemetry,
  SQAA_CODEX_POST_TOOL_USE_CALLER_COMMAND,
  SQAA_HOOK_TELEMETRY_EXIT_CODE,
} from '@/commands/analyze/sqaa-analysis-telemetry.ts';
import { buildSqaaRunReport, runSqaaAnalysis } from '@/commands/analyze/sqaa-run.ts';
import { isSonarQubeCloud } from '@/core/auth/auth-resolver.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import logger from '@/core/observability/logger.ts';

import {
  formatSqaaJsonReportForHook,
  writePostToolUseHookOutput,
  writePostToolUseUserMessage,
} from './format-sqaa-hook-context.ts';
import type { HookCommandResult } from './hook-command-result.ts';
import { takeOtherConnectionNotice } from './other-connection-hook-notice.ts';
import { readStdinJson } from './stdin.ts';
import { emitVortexUnavailableHookNotice } from './vortex-unavailable-hook-notice.ts';

interface CodexPostToolUsePayload {
  session_id?: string;
}

export async function codexPostToolUse(ctx: CommandInvocationContext): Promise<HookCommandResult> {
  // Best-effort: when Codex pipes PostToolUse JSON, capture session_id. Skip when
  // stdin is a TTY — otherwise readStdinJson waits up to 5s for data that never
  // arrives. Env-based CODEX_* ids still resolve for mid-command SQAA without this.
  let fromHook: string | null = null;
  if (!process.stdin.isTTY) {
    try {
      const payload = await readStdinJson<CodexPostToolUsePayload>();
      fromHook = payload.session_id ?? null;
    } catch {
      // ignore
    }
  }

  const connection = await ctx.resolveConnection();
  // Cloud addresses an organization; Server has none and resolves it from the instance.
  if (!connection || (isSonarQubeCloud(connection.auth.serverUrl) && !connection.auth.orgKey)) {
    return { agentSessionId: fromHook };
  }
  const { auth } = connection;

  const runStart = performance.now();
  let run: Awaited<ReturnType<typeof runSqaaAnalysis>>;
  try {
    // No `project`: the change set is split across the projects that own its files, and a
    // repository with none configured skips without output.
    run = await runSqaaAnalysis(
      { force: true, format: 'json', forcedDepth: 'STANDARD' },
      connection,
      {
        console: ctx.console,
        format: 'json',
        requireProject: false,
        silentSkip: true,
        telemetryCallerCommand: SQAA_CODEX_POST_TOOL_USE_CALLER_COMMAND,
        telemetryProcessExitCode: SQAA_HOOK_TELEMETRY_EXIT_CODE,
        ctx,
        sessionId: fromHook ?? undefined,
      },
    );
  } catch (err) {
    recordSqaaAnalysisTelemetry(
      ctx,
      auth,
      SQAA_CODEX_POST_TOOL_USE_CALLER_COMMAND,
      { allResults: [], totalIssues: 0, totalErrors: 0, totalFailures: 1 },
      Math.round(performance.now() - runStart),
      SQAA_HOOK_TELEMETRY_EXIT_CODE,
    );
    logger.debug(`Codex PostToolUse SQAA analysis failed: ${(err as Error).message}`);
    return { agentSessionId: fromHook };
  }

  if (!run) return { agentSessionId: fromHook };
  const report = buildSqaaRunReport(run.prepared, run.tally);

  if (report.globalError?.kind === 'forbidden') {
    await emitVortexUnavailableHookNotice(connection);
    return { agentSessionId: fromHook };
  }

  try {
    const recorded = run.prepared.otherConnection;
    const notice = recorded && takeOtherConnectionNotice(recorded, auth);
    const text = formatSqaaJsonReportForHook(report);
    if (notice) {
      writePostToolUseUserMessage(notice, text);
    } else if (text) {
      writePostToolUseHookOutput(text);
    }
  } catch (err) {
    logger.debug(`Codex PostToolUse SQAA hook output failed: ${(err as Error).message}`);
  }

  return { agentSessionId: fromHook };
}
