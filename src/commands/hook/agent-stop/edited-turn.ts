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

import { fingerprintEditedWorktrees } from '@/commands/analyze/sqaa-fingerprint.ts';
import type { EditedWorktree } from '@/commands/analyze/sqaa-types.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import {
  type AnalysisSession,
  resetAnalysisCounterIfIdle,
} from '@/core/vortex/deep-analysis/state.ts';
import { clearTurnEdits, readTurnEdits } from '@/core/vortex/deep-analysis/turn-edits.ts';

import { formatSqaaJsonReportForHook } from '../format-sqaa-hook-context.ts';
import { isEditedWorktreeStillValid, resolveEditedWorktrees } from './edited-worktrees.ts';
import type { EditedTurnInput, StopTarget, StopTurnPlan } from './types.ts';

export async function resolveEditedTurn(
  ctx: CommandInvocationContext,
  session: AnalysisSession,
  { generationId, workspaceRoots, skipAnalysisReason }: EditedTurnInput,
): Promise<StopTurnPlan | null> {
  if (!generationId || skipAnalysisReason) {
    if (generationId) clearTurnEdits(session, generationId);
    resetAnalysisCounterIfIdle(session);
    return null;
  }
  const edits = readTurnEdits(session, generationId);
  const turn = { generationId, edits };
  const paths = edits.map(({ path }) => path);
  const worktrees = await resolveEditedWorktrees(workspaceRoots, paths);
  const connection = worktrees.length ? await ctx.resolveConnection() : null;
  if (!connection) {
    resetAnalysisCounterIfIdle(session, turn);
    return null;
  }
  return {
    connection,
    turn,
    targets: worktrees.map((worktree) => toWorktreeTarget(worktree, workspaceRoots)),
    fingerprint: fingerprintEditedWorktrees(worktrees),
    refresh: async () =>
      fingerprintEditedWorktrees(await resolveEditedWorktrees(workspaceRoots, paths)),
    findingsHeader:
      'Vortex analysis found issues. Fix only the listed files in their specified worktrees.',
    staleReason: 'edited files changed during analysis',
  };
}

function toWorktreeTarget(worktree: EditedWorktree, workspaceRoots: string[]): StopTarget {
  const originalPaths = new Set(worktree.editedFiles);
  return {
    options: { cwd: worktree.cwd, editedFiles: worktree.editedFiles, branch: worktree.branch },
    validateFiles: async (files) => {
      // Project discovery can canonicalize a path again after a symlink change.
      const editedFiles = files?.map((file) => file.absolutePath) ?? worktree.editedFiles;
      if (editedFiles.some((path) => !originalPaths.has(path))) return false;
      return isEditedWorktreeStillValid(workspaceRoots, { ...worktree, editedFiles });
    },
    formatReport: (report) => {
      const findings = formatSqaaJsonReportForHook(report, { findingsOnly: true });
      if (!findings) return null;
      const branch = worktree.branch ? ` (branch ${worktree.branch})` : '';
      return `Worktree ${worktree.cwd}${branch}\n${findings}`;
    },
  };
}
