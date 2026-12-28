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

import { createHash } from 'node:crypto';

import { SQAA_AGENT_STOP_CALLER_COMMAND } from '@/commands/analyze/sqaa-analysis-telemetry.ts';
import { prepareSqaaRun } from '@/commands/analyze/sqaa-context.ts';
import type { SqaaJsonReport } from '@/commands/analyze/sqaa-display.ts';
import {
  fingerprintEditedWorktrees,
  fingerprintGitChangeSet,
} from '@/commands/analyze/sqaa-fingerprint.ts';
import type { SqaaPath } from '@/commands/analyze/sqaa-paths.ts';
import {
  buildSqaaRunReport,
  type CompletedSqaaRun,
  runPreparedSqaaAnalysis,
} from '@/commands/analyze/sqaa-run.ts';
import type { AnalyzeSqaaOptions, SqaaPreparedRunOptions } from '@/commands/analyze/sqaa-types.ts';
import type { RecordedConnection } from '@/core/auth/recorded-connection.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { tryRunGit } from '@/core/host/git/exec.ts';
import logger from '@/core/observability/logger.ts';
import type { SonarConnection } from '@/core/server/connection.ts';
import type { AnalysisSession } from '@/core/vortex/deep-analysis/state.ts';
import {
  acquireAnalysisLock,
  finishAnalysis,
  resetAnalysisCounterIfIdle,
} from '@/core/vortex/deep-analysis/state.ts';
import { closeTurnBaseline } from '@/core/vortex/deep-analysis/turn-baseline.ts';
import { deleteTurnEdits, readTurnEdits } from '@/core/vortex/deep-analysis/turn-edits.ts';

import { formatSqaaJsonReportForHook } from '../format-sqaa-hook-context.ts';
import type { HookCommandResult } from '../hook-command-result.ts';
import { takeOtherConnectionNotice } from '../other-connection-hook-notice.ts';
import { readStdinJson } from '../stdin.ts';
import { claudeAdapter, claudeCodexAdapter } from './agent-adapters/claude-codex-adapter.ts';
import { copilotAdapter } from './agent-adapters/copilot-adapter.ts';
import { cursorAdapter } from './agent-adapters/cursor-adapter.ts';
import { devinAdapter } from './agent-adapters/devin-adapter.ts';
import { openCodeAdapter } from './agent-adapters/opencode-adapter.ts';
import { piAdapter } from './agent-adapters/pi-adapter.ts';
import {
  type EditedWorktree,
  isEditedWorktreeStillValid,
  resolveEditedWorktrees,
} from './edited-worktrees.ts';
import { resolveTurnChanges } from './turn-changes.ts';
import type { StopAgent, StopAgentAdapter, StopInput, StopOutput } from './types.ts';

const ANALYSIS_LIMIT = 3;
const ADAPTERS: Record<StopAgent, StopAgentAdapter> = {
  claude: claudeAdapter,
  codex: claudeCodexAdapter,
  copilot: copilotAdapter,
  cursor: cursorAdapter,
  devin: devinAdapter,
  opencode: openCodeAdapter,
  pi: piAdapter,
};

interface StopTarget {
  options: AnalyzeSqaaOptions;
  formatReport: (report: SqaaJsonReport) => string | null;
  validateBeforeRun?: () => Promise<boolean>;
  validateProjectFiles?: (files: readonly SqaaPath[]) => Promise<boolean>;
}

interface StopTurnPlan {
  connection: SonarConnection;
  targets: StopTarget[];
  fingerprint: string;
  scopeLockKey?: string;
  refresh: () => Promise<string>;
  findingsHeader: string;
  staleReason: string;
  supportsSystemMessage: boolean;
  notice?: string;
  onAnalysisFinished?: () => void;
}

type TargetAnalysisOutcome =
  | { kind: 'ok'; run: CompletedSqaaRun }
  | { kind: 'skipped'; otherConnection?: RecordedConnection }
  | { kind: 'failed' };

export function getStopAgentAdapter(agent: string): StopAgentAdapter | undefined {
  return Object.hasOwn(ADAPTERS, agent) ? ADAPTERS[agent as StopAgent] : undefined;
}

export async function agentStop(
  ctx: CommandInvocationContext,
  agent: string,
): Promise<HookCommandResult> {
  let sessionId: string | undefined;
  try {
    const adapter = getStopAgentAdapter(agent);
    if (!adapter) return { agentSessionId: null };
    const input = adapter.parse(await readStdinJson<unknown>());
    sessionId = input.sessionId;
    const output = await resolveStopAnalysis(ctx, agent, input, adapter);
    if (output) process.stdout.write(JSON.stringify(adapter.emit(output)) + '\n');
  } catch (error) {
    logger.debug('Stop analysis skipped', error);
    if (sessionId) resetAnalysisCounterIfIdle({ agent, session_id: sessionId });
  }
  return { agentSessionId: sessionId ?? null };
}

function tryCleanup(label: string, action: () => void): void {
  try {
    action();
  } catch (error) {
    logger.debug(label, error);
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
  adapter: StopAgentAdapter,
): Promise<StopOutput | null> {
  if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '') {
    logger.debug('Vortex stop analysis skipped: no session id');
    return null;
  }
  const session = { agent, session_id: input.sessionId };
  if (input.editedTurn) {
    return resolveEditedTurn(
      ctx,
      session,
      input,
      input.editedTurn,
      adapter.supportsSystemMessage === true,
    );
  }
  return resolveChangeSetTurn(ctx, session, input, adapter);
}

// Prefix keeps generation lock keys disjoint from raw SHA-256 content fingerprints.
function generationLockKey(session: AnalysisSession, generationId: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([session.agent, session.session_id, generationId]))
    .digest('hex');
  return `generation:${digest}`;
}

async function resolveEditedTurn(
  ctx: CommandInvocationContext,
  session: AnalysisSession,
  input: StopInput,
  editedTurn: NonNullable<StopInput['editedTurn']>,
  supportsSystemMessage: boolean,
): Promise<StopOutput | null> {
  const { generationId, workspaceRoots } = editedTurn;
  if (!generationId) return skipStopAnalysis(session, 'no generation id');
  if (input.skipAnalysisReason) {
    // Drain aborted turns immediately so a later stop cannot reuse their files.
    deleteTurnEdits(session, generationId);
    return skipStopAnalysis(session, input.skipAnalysisReason);
  }
  const edits = readTurnEdits(session, generationId);
  if (!edits.length) return skipStopAnalysis(session, 'no edited files');
  const paths = edits.map(({ path }) => path);
  const cleanup = () => {
    tryCleanup('Turn edits cleanup failed', () => {
      deleteTurnEdits(session, generationId, edits);
    });
  };
  const worktrees = await resolveEditedWorktrees(workspaceRoots, paths);
  if (!worktrees.length) {
    cleanup();
    return skipStopAnalysis(session, 'no edited files');
  }
  const connection = await ctx.resolveConnection();
  if (!connection) {
    cleanup();
    return skipStopAnalysis(session, 'no connection');
  }
  return analyzeTurn(ctx, session, {
    connection,
    targets: worktrees.map((worktree) => toWorktreeTarget(worktree, workspaceRoots)),
    fingerprint: fingerprintEditedWorktrees(worktrees),
    scopeLockKey: generationLockKey(session, generationId),
    refresh: async () =>
      fingerprintEditedWorktrees(
        await resolveEditedWorktrees(workspaceRoots, paths, { fresh: true }),
      ),
    findingsHeader:
      'Vortex analysis found issues. Fix only the listed files in their specified worktrees.',
    staleReason: 'edited files changed during analysis',
    supportsSystemMessage,
    onAnalysisFinished: cleanup,
  });
}

async function resolveChangeSetTurn(
  ctx: CommandInvocationContext,
  session: AnalysisSession,
  input: StopInput,
  adapter: StopAgentAdapter,
): Promise<StopOutput | null> {
  if (input.skipAnalysisReason) return skipStopAnalysis(session, input.skipAnalysisReason);
  // An empty cwd would resolve to the hook process's own directory instead of the agent's.
  if (typeof input.cwd !== 'string' || input.cwd.trim() === '') {
    return skipStopAnalysis(session, 'no working directory');
  }
  const connection = await ctx.resolveConnection();
  if (!connection) return skipStopAnalysis(session, 'no connection');
  if (!(await tryRunGit(['rev-parse', '--show-toplevel'], input.cwd))) {
    return skipStopAnalysis(session, 'not a Git repository');
  }
  if (!(await tryRunGit(['rev-parse', '--verify', 'HEAD'], input.cwd))) {
    return skipStopAnalysis(session, 'HEAD is unborn');
  }
  const turn = await resolveTurnChanges(session, input.cwd, adapter.recordsTurnBaselines === true);
  if (!adapter.supportsSystemMessage) turn.notice = undefined;
  let output: StopOutput | null = null;
  try {
    if (turn.emptyReason) {
      skipStopAnalysis(session, turn.emptyReason);
      return turn.notice
        ? { findings: '', systemMessage: `Vortex analysis was skipped: ${turn.notice}.` }
        : null;
    }
    const cwd = input.cwd;
    const refresh = () => fingerprintGitChangeSet(cwd, { base: turn.base });
    output = await analyzeTurn(ctx, session, {
      connection,
      targets: [{ options: { cwd, base: turn.base }, formatReport: formatSqaaJsonReportForHook }],
      fingerprint: await refresh(),
      refresh,
      findingsHeader: 'Vortex analysis found the following issues. Fix them:',
      staleReason: 'the Git change set changed during analysis',
      supportsSystemMessage: adapter.supportsSystemMessage === true,
      notice: turn.notice,
    });
    return output;
  } finally {
    if (!output?.findings && turn.baseline) {
      const baseline = turn.baseline;
      tryCleanup('Turn baseline cleanup failed', () => {
        closeTurnBaseline(session, baseline);
      });
    }
  }
}

function formatTargetRun(target: StopTarget, run: CompletedSqaaRun): string | null {
  if (run.tally.totalIssues === 0) return null;
  return target.formatReport(buildSqaaRunReport(run.prepared, run.tally));
}

async function runPlanTargets(
  ctx: CommandInvocationContext,
  plan: StopTurnPlan,
): Promise<
  | { kind: 'ok'; sections: string[] }
  | { kind: 'skipped'; otherConnection?: RecordedConnection }
  | { kind: 'failed' }
> {
  let analyzed = 0;
  let otherConnection: RecordedConnection | undefined;
  const sections: string[] = [];
  for (const target of plan.targets) {
    if (target.validateBeforeRun && !(await target.validateBeforeRun())) {
      logger.debug(`Vortex stop analysis skipped: ${plan.staleReason}`);
      return { kind: 'failed' };
    }
    const result = await analyzeTarget(
      ctx,
      plan.connection,
      target.options,
      target.validateProjectFiles,
    );
    if (result.kind === 'failed') return { kind: 'failed' };
    if (result.kind === 'skipped') {
      otherConnection ??= result.otherConnection;
      continue;
    }
    analyzed += 1;
    const section = formatTargetRun(target, result.run);
    if (section) sections.push(section);
  }
  return analyzed > 0 ? { kind: 'ok', sections } : { kind: 'skipped', otherConnection };
}

async function analyzeTurn(
  ctx: CommandInvocationContext,
  session: AnalysisSession,
  plan: StopTurnPlan,
): Promise<StopOutput | null> {
  const acquired = acquireAnalysisLock({
    ...session,
    fingerprint: plan.fingerprint,
    scopeLockKey: plan.scopeLockKey,
    analysisLimit: ANALYSIS_LIMIT,
  });
  if (!acquired) {
    logger.debug(
      'Vortex stop analysis skipped: the result is cached, analysis is already running, or the analysis limit was reached',
    );
    // Keep unread/unanalyzed paths intact while another analysis owns the session lock.
    if (resetAnalysisCounterIfIdle(session)) plan.onAnalysisFinished?.();
    return null;
  }
  let outcome: 'continue' | 'stop' | 'failed' = 'failed';
  try {
    const ran = await runPlanTargets(ctx, plan);
    if (ran.kind === 'failed') return null;
    if (ran.kind === 'skipped') {
      // Only agents with a system message can be told without forcing another turn.
      const notice =
        plan.supportsSystemMessage &&
        ran.otherConnection &&
        takeOtherConnectionNotice(ran.otherConnection, plan.connection.auth);
      return notice ? { findings: '', systemMessage: notice } : null;
    }
    // Another agent or the user edited files during analysis, so these results are outdated.
    if ((await plan.refresh()) !== plan.fingerprint) {
      logger.debug(`Vortex stop analysis skipped: ${plan.staleReason}`);
      return null;
    }
    const result = stopFeedback(ran.sections.join('\n\n'), plan.findingsHeader, plan.notice);
    outcome = result.outcome;
    return result.output;
  } finally {
    // Expired ownership rejects late results before continuation can reach the agent.
    finishAnalysis(acquired.lock, outcome);
    plan.onAnalysisFinished?.();
  }
}

async function analyzeTarget(
  ctx: CommandInvocationContext,
  connection: SonarConnection,
  options: AnalyzeSqaaOptions,
  validateProjectFiles?: (files: readonly SqaaPath[]) => Promise<boolean>,
): Promise<TargetAnalysisOutcome> {
  // validateBeforeRun already verified the full worktree right before prepareSqaaRun, so only
  // revalidate each subsequent monorepo project's files after earlier project HTTP waits.
  let projectIndex = 0;
  const beforeProject = validateProjectFiles
    ? (files: readonly SqaaPath[]) =>
        projectIndex++ === 0 ? Promise.resolve(true) : validateProjectFiles(files)
    : undefined;
  const runOptions: SqaaPreparedRunOptions = {
    console: ctx.console,
    format: 'json',
    requireProject: false,
    silentSkip: true,
    noteFocusedProject: false,
    onExecutionError: 'record-and-skip',
    telemetryCtx: ctx,
    telemetryCallerCommand: SQAA_AGENT_STOP_CALLER_COMMAND,
    telemetryProcessExitCode: 0,
    beforeProject,
  };
  const prepared = await prepareSqaaRun(
    { ...options, forcedDepth: 'DEEP', format: 'json' },
    connection,
    ctx.console,
    runOptions,
  );
  if (!prepared || prepared.files.displayPaths.length === 0) {
    logger.debug('Vortex stop target skipped: no project or analyzable files');
    return { kind: 'skipped', otherConnection: prepared?.otherConnection };
  }
  const run = await runPreparedSqaaAnalysis(prepared, runOptions);
  if (!run || run.tally.globalError || run.tally.totalFailures > 0 || run.tally.totalErrors > 0) {
    logger.debug(
      'Vortex stop analysis skipped: no complete analysis result',
      {
        files: prepared.files.displayPaths.length,
        failures: run?.tally.totalFailures,
        errors: run?.tally.totalErrors,
      },
      run?.tally.globalError,
    );
    return { kind: 'failed' };
  }
  return { kind: 'ok', run };
}

function toWorktreeTarget(worktree: EditedWorktree, workspaceRoots: string[]): StopTarget {
  return {
    options: { cwd: worktree.cwd, editedFiles: worktree.editedFiles, branch: worktree.branch },
    validateBeforeRun: () => isEditedWorktreeStillValid(workspaceRoots, worktree),
    validateProjectFiles: (files) =>
      isEditedWorktreeStillValid(workspaceRoots, {
        ...worktree,
        editedFiles: files.map((file) => file.absolutePath),
      }),
    formatReport: (report) => {
      if (!report.files.some((file) => file.issues.length > 0)) return null;
      const findings = formatSqaaJsonReportForHook(
        { ...report, ignored: [], failures: [], skipped: [] },
        { findingsOnly: true },
      );
      if (!findings) return null;
      const branch = worktree.branch ? ` (branch ${worktree.branch})` : '';
      return `Worktree ${worktree.cwd}${branch}\n${findings}`;
    },
  };
}

function stopFeedback(
  feedback: string,
  findingsHeader: string,
  notice?: string,
): { outcome: 'continue' | 'stop'; output: StopOutput | null } {
  const systemMessage = notice
    ? `Vortex analysis could only check uncommitted files: ${notice}.`
    : undefined;
  if (!feedback) {
    return { outcome: 'stop', output: systemMessage ? { findings: '', systemMessage } : null };
  }
  return {
    outcome: 'continue',
    output: {
      findings: `${findingsHeader}\n\n${feedback}`,
      ...(systemMessage ? { systemMessage } : {}),
    },
  };
}
