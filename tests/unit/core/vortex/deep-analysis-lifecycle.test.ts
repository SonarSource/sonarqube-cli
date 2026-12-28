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

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Statement } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import * as config from '@/core/config-constants.ts';
import { readAnalysisCounter, withAnalysisState } from '@/core/vortex/deep-analysis/db.ts';
import { acquireAnalysisLock, finishAnalysis } from '@/core/vortex/deep-analysis/state.ts';
import {
  clearTurnEdits,
  deleteTurnEdits,
  readTurnEdits,
  recordTurnEdit,
} from '@/core/vortex/deep-analysis/turn-edits.ts';

describe('deep analysis database connection lifecycle', () => {
  let directory: string;
  let path: ReturnType<typeof spyOn>;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'deep-analysis-lifecycle-'));
    path = spyOn(config, 'getVortexAnalysisDbPath').mockReturnValue(join(directory, 'state.db'));
  });
  afterEach(() => {
    path.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  });

  it.each([false, true])('finalizes statements when the transaction fails=%s', (fails) => {
    let statement: Statement | undefined;
    const operation = () =>
      withAnalysisState((db) => {
        statement = db.prepare('SELECT count(*) FROM vortex_analysis_locks');
        statement.get();
        if (fails) throw new Error('Test transaction failure');
      });
    if (fails) expect(operation).toThrow('Could not update Vortex analysis state.');
    else operation();
    // close() alone leaves this statement and its WAL connection alive until collection.
    expect(() => statement?.get()).toThrow('Database has closed');
    expect(withAnalysisState((db) => db.query('PRAGMA integrity_check').get())).toEqual({
      integrity_check: 'ok',
    });
  });

  it('decides whether to consume a rejected snapshot before releasing the transaction', () => {
    const session = { agent: 'cursor', session_id: 'chat' };
    const generationId = 'gen-1';
    const acquire = (fingerprint: string) =>
      acquireAnalysisLock({
        ...session,
        fingerprint,
        analysisLimit: 3,
        turn: { generationId, edits: readTurnEdits(session, generationId) },
      });
    const count = () => withAnalysisState((db) => readAnalysisCounter(db, session)?.analysis_count);
    recordTurnEdit(session, generationId, '/repo/a.ts');
    const first = acquire('a')!;
    recordTurnEdit(session, generationId, '/repo/b.ts');
    expect(acquire('ab')).toBeNull();
    finishAnalysis(first.lock, 'continue');
    expect(count()).toBe(1);
    expect(readTurnEdits(session, generationId)).toEqual([{ path: '/repo/b.ts', revision: 1 }]);

    const next = acquire('b')!;
    finishAnalysis(next.lock, 'continue');
    expect(count()).toBe(2);
    recordTurnEdit(session, generationId, '/repo/b.ts');
    expect(acquire('b')).toBeNull();
    expect(count()).toBe(0);
    expect(readTurnEdits(session, generationId)).toEqual([]);
  });

  it('records, reads, expires, and deletes turn edits scoped by revision or generation', () => {
    const session = { agent: 'cursor', session_id: 'chat' };
    recordTurnEdit(session, 'g1', '/repo/a.ts');
    recordTurnEdit(session, 'g1', '/repo/a.ts');
    recordTurnEdit(session, 'g1', '/repo/b.ts');
    expect(readTurnEdits(session, 'g1').sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: '/repo/a.ts', revision: 2 },
      { path: '/repo/b.ts', revision: 1 },
    ]);

    deleteTurnEdits(session, 'g1', [{ path: '/repo/a.ts', revision: 1 }]);
    expect(readTurnEdits(session, 'g1').sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: '/repo/a.ts', revision: 2 },
      { path: '/repo/b.ts', revision: 1 },
    ]);

    deleteTurnEdits(session, 'g1', [{ path: '/repo/a.ts', revision: 2 }]);
    expect(readTurnEdits(session, 'g1')).toEqual([{ path: '/repo/b.ts', revision: 1 }]);

    recordTurnEdit(session, 'g2', '/repo/old.ts');
    clearTurnEdits(session, 'g1');
    expect(readTurnEdits(session, 'g1')).toEqual([]);
    expect(readTurnEdits(session, 'g2')).toEqual([{ path: '/repo/old.ts', revision: 1 }]);

    withAnalysisState((db) => db.run('UPDATE vortex_turn_edits SET updated_at = 0'));
    expect(readTurnEdits(session, 'g2')).toEqual([]);
  });
});
