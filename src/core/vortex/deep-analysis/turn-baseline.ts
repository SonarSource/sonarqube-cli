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

import { CommandFailedError } from '@/core/commands/command-error.ts';

import { type AnalysisSession, hasRunningAnalysesForSession, withAnalysisState } from './db.ts';

export const TURN_BASELINE_RETENTION_SECONDS = 24 * 60 * 60;

function assertSession(session: AnalysisSession): void {
  if (!session.agent.trim() || !session.session_id.trim()) {
    throw new CommandFailedError('A turn baseline requires an agent and session ID.');
  }
}

export function readTurnBaseline(session: AnalysisSession): string | undefined {
  assertSession(session);
  return withAnalysisState((db, now) => {
    db.prepare('DELETE FROM vortex_turn_baselines WHERE created_at <= ?').run(
      now - TURN_BASELINE_RETENTION_SECONDS,
    );
    return db
      .prepare<{ baseline_sha: string }, [string, string]>(
        'SELECT baseline_sha FROM vortex_turn_baselines WHERE agent = ? AND session_id = ?',
      )
      .get(session.agent, session.session_id)?.baseline_sha;
  });
}

export function openTurnBaseline(session: AnalysisSession, sha: string): void {
  assertSession(session);
  if (!/^[a-f0-9]{40,64}$/.test(sha)) {
    throw new CommandFailedError('Invalid turn baseline commit.');
  }
  withAnalysisState((db, now) => {
    db.prepare('DELETE FROM vortex_turn_baselines WHERE created_at <= ?').run(
      now - TURN_BASELINE_RETENTION_SECONDS,
    );
    if (hasRunningAnalysesForSession(db, session, now)) return;
    db.prepare(
      `INSERT INTO vortex_turn_baselines (agent, session_id, baseline_sha, created_at)
      VALUES (?, ?, ?, ?) ON CONFLICT (agent, session_id) DO UPDATE
      SET baseline_sha = excluded.baseline_sha, created_at = excluded.created_at`,
    ).run(session.agent, session.session_id, sha, now);
  });
}

export function closeTurnBaseline(session: AnalysisSession, expectedSha: string): void {
  assertSession(session);
  withAnalysisState((db, now) => {
    // A concurrent Stop still owns this turn until its analysis finishes.
    if (hasRunningAnalysesForSession(db, session, now)) return;
    db.prepare(
      `DELETE FROM vortex_turn_baselines
      WHERE agent = ? AND session_id = ? AND baseline_sha = ?`,
    ).run(session.agent, session.session_id, expectedSha);
  });
}
