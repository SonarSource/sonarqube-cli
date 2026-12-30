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
import { prepareSqaaRun } from '@/commands/analyze/sqaa-context.ts';
import { renderPlainAnalyzedFileLines } from '@/commands/analyze/sqaa-display.ts';
import { fingerprintEditedWorktrees } from '@/commands/analyze/sqaa-fingerprint.ts';
import { type CompletedSqaaRun, runPreparedSqaaAnalysis } from '@/commands/analyze/sqaa-run.ts';
import type { EditedWorktree, SqaaPreparedRunOptions } from '@/commands/analyze/sqaa-types.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import type { SonarConnection } from '@/core/server/connection.ts';
import {
  acquireAnalysisLock,
  type AnalysisSession,
  finishAnalysis,
  resetAnalysisCounterIfIdle,
  startAnalysisLockRenewal,
} from '@/core/vortex/deep-analysis/state.ts';
import { clearTurnEdits, readTurnEdits } from '@/core/vortex/deep-analysis/turn-edits.ts';

import { isEditedWorktreeStillValid, resolveEditedWorktrees } from './edited-worktrees.ts';
import type { EditedTurnInput, StopOutput } from './types.ts';

export const ANALYSIS_LIMIT = 3;

export function stopRunOptions(ctx: CommandInvocationContext): SqaaPreparedRunOptions {
  return {
    console: ctx.console,
    format: 'json',
    requireProject: false,
    silentSkip: true,
    noteFocusedProject: false,
    onExecutionError: 'record-and-skip',
    telemetryCtx: ctx,
    telemetryCallerCommand: SQAA_AGENT_STOP_CALLER_COMMAND,
    telemetryProcessExitCode: 0,
  };
}

function formatFindings(target: EditedWorktree, run: CompletedSqaaRun): string {
  const lines = run.tally.allResults.flatMap((file) =>
    'issues' in file && file.issues.length
      ? renderPlainAnalyzedFileLines(file.filePath, file.issues)
      : [],
  );
  const branch = target.branch ? ` (branch ${target.branch})` : '';
  return [`Worktree ${target.cwd}${branch}`, ...lines].join('\n');
}

async function analyzeWorktrees(
  ctx: CommandInvocationContext,
  connection: SonarConnection,
  workspaceRoots: readonly string[],
  targets: EditedWorktree[],
  hasSnapshot: () => boolean,
): Promise<string[] | null> {
  let sections: string[] | null = null;
  const options = stopRunOptions(ctx);
  for (const target of targets) {
    const prepared = await prepareSqaaRun(
      { ...target, forcedDepth: 'DEEP', format: 'json' },
      connection,
      ctx.console,
      options,
    );
    // Project discovery excludes unowned files and projects on other connections.
    if (!prepared?.files.displayPaths.length) continue;
    const original = new Set(target.editedFiles);
    const run = await runPreparedSqaaAnalysis(prepared, {
      ...options,
      beforeProject: async (files) => {
        // Discovery may have canonicalized a path again after a symlink changed.
        const editedFiles = files.map((file) => file.absolutePath);
        if (editedFiles.some((path) => !original.has(path))) return false;
        const valid = await isEditedWorktreeStillValid(workspaceRoots, { ...target, editedFiles });
        return valid && hasSnapshot();
      },
    });
    if (!run) return null;
    const { tally } = run;
    if (tally.globalError || tally.totalFailures || tally.totalErrors) return null;
    if (tally.allResults.length !== prepared.files.displayPaths.length) return null;
    sections ??= [];
    if (tally.totalIssues) sections.push(formatFindings(target, run));
  }
  return sections;
}

export async function analyzeEditedTurn(
  ctx: CommandInvocationContext,
  session: AnalysisSession,
  { generationId, workspaceRoots, skipAnalysisReason }: EditedTurnInput,
): Promise<StopOutput | null> {
  if (!generationId || skipAnalysisReason) {
    if (generationId) clearTurnEdits(session, generationId);
    resetAnalysisCounterIfIdle(session);
    return null;
  }
  const edits = readTurnEdits(session, generationId);
  const turn = { generationId, edits };
  const paths = edits.map((edit) => edit.path);
  const targets = await resolveEditedWorktrees(workspaceRoots, paths);
  const connection = targets.length ? await ctx.resolveConnection() : null;
  if (!connection) {
    resetAnalysisCounterIfIdle(session, turn);
    return null;
  }
  const fingerprint = fingerprintEditedWorktrees(targets);
  const acquired = acquireAnalysisLock({
    ...session,
    fingerprint,
    turn,
    analysisLimit: ANALYSIS_LIMIT,
  });
  if (!acquired) return null;

  // An abort, overlapping stop or re-edit may have invalidated the snapshot during discovery.
  const lease = startAnalysisLockRenewal(acquired.lock);
  const hasSnapshot = () => {
    if (!lease.renew()) return false;
    const revisions = new Set(readTurnEdits(session, generationId).map((edit) => edit.revision));
    return edits.every((edit) => revisions.has(edit.revision));
  };
  let outcome: 'continue' | 'stop' | 'failed' = 'failed';
  try {
    const sections = await analyzeWorktrees(ctx, connection, workspaceRoots, targets, hasSnapshot);
    if (!sections) return null;
    const current = await resolveEditedWorktrees(workspaceRoots, paths);
    if (!hasSnapshot() || fingerprintEditedWorktrees(current) !== fingerprint) return null;
    outcome = sections.length ? 'continue' : 'stop';
    if (!sections.length) return null;
    return {
      findings: [
        'Vortex analysis found issues. Fix only the listed files in their specified worktrees.',
        ...sections,
      ].join('\n\n'),
    };
  } finally {
    lease.stop();
    finishAnalysis(acquired.lock, outcome);
  }
}
