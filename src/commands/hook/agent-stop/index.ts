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

import { SQAA_AGENT_STOP_CALLER_COMMAND } from '@/commands/analyze/sqaa-analysis-telemetry.ts';
import { fingerprintGitChangeSet } from '@/commands/analyze/sqaa-fingerprint.ts';
import { buildSqaaRunReport, runSqaaAnalysis } from '@/commands/analyze/sqaa-run.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { tryRunGit } from '@/core/host/git/exec.ts';
import logger from '@/core/observability/logger.ts';
import type { AnalysisSession } from '@/core/vortex/deep-analysis/state.ts';
import {
  acquireAnalysisLock,
  finishAnalysis,
  resetAnalysisCounterIfIdle,
} from '@/core/vortex/deep-analysis/state.ts';
import { readTurnBaseline } from '@/core/vortex/deep-analysis/turn-baseline.ts';

import { formatSqaaJsonReportForHook } from '../format-sqaa-hook-context.ts';
import type { HookCommandResult } from '../hook-command-result.ts';
import { readStdinJson } from '../stdin.ts';
import { claudeCodexAdapter } from './agent-adapters/claude-codex-adapter.ts';
import { copilotAdapter } from './agent-adapters/copilot-adapter.ts';
import { cursorAdapter } from './agent-adapters/cursor-adapter.ts';
import { devinAdapter } from './agent-adapters/devin-adapter.ts';
import { openCodeAdapter } from './agent-adapters/opencode-adapter.ts';
import { piAdapter } from './agent-adapters/pi-adapter.ts';
import { closeCompletedTurn, resolveTurnChanges } from './turn-changes.ts';
import type { StopAgent, StopAgentAdapter, StopInput, StopOutput } from './types.ts';

const ANALYSIS_LIMIT = 3;
const ADAPTERS: Record<StopAgent, StopAgentAdapter> = {
  claude: {
    ...claudeCodexAdapter,
    emit: (output) => ({
      ...(output.findings ? { decision: 'block', reason: output.findings } : {}),
      ...(output.systemMessage ? { systemMessage: output.systemMessage } : {}),
    }),
  },
  codex: claudeCodexAdapter,
  copilot: copilotAdapter,
  cursor: cursorAdapter,
  devin: devinAdapter,
  opencode: openCodeAdapter,
  pi: piAdapter,
};

export async function agentStop(
  ctx: CommandInvocationContext,
  agent: string,
): Promise<HookCommandResult> {
  let sessionId: string | undefined;
  let baseline: string | undefined;
  try {
    if (!Object.hasOwn(ADAPTERS, agent)) return { agentSessionId: null };
    const adapter = ADAPTERS[agent as StopAgent];
    const input = adapter.parse(await readStdinJson<unknown>());
    sessionId = input.sessionId;
    if (typeof sessionId === 'string' && sessionId.trim())
      baseline = readTurnBaseline({ agent, session_id: sessionId });
    const output = await resolveStopAnalysis(ctx, agent, input);
    if (!output?.findings && sessionId) {
      tryCloseCompletedTurn({ agent, session_id: sessionId }, baseline);
    }
    if (output) process.stdout.write(JSON.stringify(adapter.emit(output)) + '\n');
  } catch (error) {
    logger.debug('Stop analysis skipped', error);
    if (sessionId && resetAnalysisCounterIfIdle({ agent, session_id: sessionId })) {
      tryCloseCompletedTurn({ agent, session_id: sessionId }, baseline);
    }
  }
  return { agentSessionId: sessionId ?? null };
}

function tryCloseCompletedTurn(session: AnalysisSession, baseline?: string): void {
  try {
    closeCompletedTurn(session, baseline);
  } catch (closeError) {
    logger.debug('Turn baseline cleanup failed', closeError);
  }
}

function skipStopAnalysis(session: AnalysisSession, reason: string): StopOutput | null {
  logger.debug(`Vortex stop analysis skipped: ${reason}`);
  resetAnalysisCounterIfIdle(session);
  return null;
}

async function resolveStopAnalysis(
  ctx: CommandInvocationContext,
  agent: string,
  input: StopInput,
): Promise<StopOutput | null> {
  if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '') {
    logger.debug('Vortex stop analysis skipped: no session id');
    return null;
  }
  const session = { agent, session_id: input.sessionId };
  if (input.skipAnalysisReason) {
    return skipStopAnalysis(session, input.skipAnalysisReason);
  }
  // An empty cwd would resolve to the hook process's own directory instead of the agent's.
  if (typeof input.cwd !== 'string' || input.cwd.trim() === '') {
    return skipStopAnalysis(session, 'no working directory');
  }
  const connection = await ctx.resolveConnection();
  if (!connection) {
    return skipStopAnalysis(session, 'no connection');
  }
  if (!(await tryRunGit(['rev-parse', '--show-toplevel'], input.cwd))) {
    return skipStopAnalysis(session, 'not a Git repository');
  }
  if (!(await tryRunGit(['rev-parse', '--verify', 'HEAD'], input.cwd))) {
    return skipStopAnalysis(session, 'HEAD is unborn');
  }
  const turn = await resolveTurnChanges(session, input.cwd);
  if (turn.emptyReason) {
    skipStopAnalysis(session, turn.emptyReason);
    return turn.notice && agent === 'claude'
      ? { findings: '', systemMessage: `Vortex analysis was skipped: ${turn.notice}.` }
      : null;
  }
  const options = { base: turn.base };
  const fingerprint = await fingerprintGitChangeSet(input.cwd, options);
  const acquired = acquireAnalysisLock({ ...session, fingerprint, analysisLimit: ANALYSIS_LIMIT });
  if (!acquired) {
    return skipStopAnalysis(
      session,
      'the result is cached, analysis is already running, or the analysis limit was reached',
    );
  }
  let outcome: 'continue' | 'stop' | 'failed' = 'failed';
  try {
    const run = await runSqaaAnalysis(
      { cwd: input.cwd, base: turn.base, forcedDepth: 'DEEP', format: 'json' },
      connection,
      {
        console: ctx.console,
        format: 'json',
        requireProject: false,
        silentSkip: true,
        noteFocusedProject: false,
        onExecutionError: 'record-and-skip',
        telemetryCtx: ctx,
        telemetryCallerCommand: SQAA_AGENT_STOP_CALLER_COMMAND,
        telemetryProcessExitCode: 0,
      },
    );
    if (
      !run ||
      run.prepared.files.displayPaths.length === 0 ||
      run.tally.globalError ||
      run.tally.totalFailures > 0 ||
      run.tally.totalErrors > 0
    ) {
      logger.debug(
        'Vortex stop analysis skipped: no complete analysis result',
        {
          files: run?.prepared.files.displayPaths.length,
          failures: run?.tally.totalFailures,
          errors: run?.tally.totalErrors,
        },
        run?.tally.globalError,
      );
      return skipStopAnalysis(session, 'no complete analysis result is available');
    }
    // Another agent or the user edited files during analysis, so these results are outdated.
    if ((await fingerprintGitChangeSet(input.cwd, options)) !== fingerprint) {
      return skipStopAnalysis(session, 'the Git change set changed during analysis');
    }
    const result = stopFeedback(run, turn.notice);
    outcome = result.outcome;
    return result.output;
  } finally {
    // Expired ownership rejects late results before continuation can reach the agent.
    finishAnalysis(acquired.lock, outcome);
  }
}

function stopFeedback(
  run: NonNullable<Awaited<ReturnType<typeof runSqaaAnalysis>>>,
  notice?: string,
): { outcome: 'continue' | 'stop'; output: StopOutput | null } {
  const feedback =
    run.tally.totalIssues > 0
      ? formatSqaaJsonReportForHook(buildSqaaRunReport(run.prepared, run.tally))
      : null;
  const systemMessage = notice
    ? `Vortex analysis could only check uncommitted files: ${notice}.`
    : undefined;
  if (!feedback) {
    return { outcome: 'stop', output: systemMessage ? { findings: '', systemMessage } : null };
  }
  return {
    outcome: 'continue',
    output: {
      findings: `Vortex analysis found the following issues. Fix them:\n\n${feedback}`,
      ...(systemMessage ? { systemMessage } : {}),
    },
  };
}
