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

import type { Database } from 'bun:sqlite';

import { CommandFailedError } from '@/core/commands/command-error.ts';

import { type AnalysisSession, withAnalysisState } from './db.ts';

export const TURN_EDIT_RETENTION_SECONDS = 24 * 60 * 60;

function assertTurnEditKey(session: AnalysisSession, generationId: string, path?: string): void {
  if (!session.agent.trim() || !session.session_id.trim() || !generationId.trim()) {
    throw new CommandFailedError('A turn edit requires an agent, session ID, and generation ID.');
  }
  if (path !== undefined && !path.trim()) {
    throw new CommandFailedError('A turn edit requires a file path.');
  }
}

function expireTurnEdits(db: Database, now: number): void {
  db.prepare('DELETE FROM vortex_turn_edits WHERE updated_at <= ?').run(
    now - TURN_EDIT_RETENTION_SECONDS,
  );
}

export function recordTurnEdit(session: AnalysisSession, generationId: string, path: string): void {
  assertTurnEditKey(session, generationId, path);
  withAnalysisState((db, now) => {
    expireTurnEdits(db, now);
    db.prepare(
      `INSERT INTO vortex_turn_edits (agent, session_id, generation_id, path, updated_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (agent, session_id, generation_id, path)
      DO UPDATE SET updated_at = excluded.updated_at`,
    ).run(session.agent, session.session_id, generationId, path, now);
  });
}

export function readTurnEdits(session: AnalysisSession, generationId: string): string[] {
  assertTurnEditKey(session, generationId);
  return withAnalysisState((db, now) => {
    expireTurnEdits(db, now);
    return db
      .prepare<{ path: string }, [string, string, string]>(
        'SELECT path FROM vortex_turn_edits WHERE agent = ? AND session_id = ? AND generation_id = ?',
      )
      .all(session.agent, session.session_id, generationId)
      .map(({ path }) => path);
  });
}

/** Delete only the read `paths` so later edits survive; omit `paths` to drain the generation. */
export function deleteTurnEdits(
  session: AnalysisSession,
  generationId: string,
  paths?: readonly string[],
): void {
  assertTurnEditKey(session, generationId);
  withAnalysisState((db, now) => {
    expireTurnEdits(db, now);
    const stmt = db.prepare(
      'DELETE FROM vortex_turn_edits WHERE agent = ? AND session_id = ? AND generation_id = ? AND (? IS NULL OR path = ?)',
    );
    if (!paths) stmt.run(session.agent, session.session_id, generationId, null, null);
    else for (const p of paths) stmt.run(session.agent, session.session_id, generationId, p, p);
  });
}
