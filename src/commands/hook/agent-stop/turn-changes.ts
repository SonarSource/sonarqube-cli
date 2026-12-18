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

import { resolveChangeSet } from '@/commands/analyze/sqaa-changeset.ts';
import { tryRunGit } from '@/core/host/git/exec.ts';
import type { AnalysisSession } from '@/core/vortex/deep-analysis/db.ts';
import { closeTurnBaseline, readTurnBaseline } from '@/core/vortex/deep-analysis/turn-baseline.ts';

export interface TurnChanges {
  base?: string;
  baseline?: string;
  emptyReason?: string;
  notice?: string;
}

export async function resolveTurnChanges(
  session: AnalysisSession,
  cwd: string,
): Promise<TurnChanges> {
  const baseline = readTurnBaseline(session);
  const reachable =
    baseline &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseline) &&
    (await tryRunGit(['rev-parse', '--verify', `${baseline}^{commit}`], cwd)) !== undefined &&
    (await tryRunGit(['merge-base', '--is-ancestor', baseline, 'HEAD'], cwd)) !== undefined;
  let base = reachable ? baseline : undefined;
  let unavailable: string | undefined;
  if (!base && session.agent === 'claude') {
    base = (await tryRunGit(['merge-base', 'HEAD', '@{upstream}'], cwd))?.trim();
    if (!base)
      unavailable = baseline
        ? 'the turn baseline is no longer reachable and no upstream merge-base is available'
        : 'no turn baseline or upstream merge-base is available';
  }
  const changes = await resolveChangeSet(cwd, { base });
  if (changes.files.length > 0) return { base, baseline, notice: unavailable };
  const head = (await tryRunGit(['rev-parse', '--verify', 'HEAD'], cwd))?.trim();
  const emptyReason =
    unavailable ??
    (reachable && head !== baseline
      ? 'HEAD moved, but the turn has no analyzable files'
      : 'the change set has no analyzable files');
  const notice = unavailable ?? (reachable && head !== baseline ? emptyReason : undefined);
  return { base, baseline, emptyReason, notice };
}

export function closeCompletedTurn(session: AnalysisSession, baseline?: string): void {
  if (baseline) closeTurnBaseline(session, baseline);
}
