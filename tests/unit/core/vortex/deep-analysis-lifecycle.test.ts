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

import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Statement } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import * as config from '@/core/config-constants.ts';
import { readAnalysisCounter, withAnalysisState } from '@/core/vortex/deep-analysis/db.ts';
import {
  acquireAnalysisLock,
  finishAnalysis,
  resetAnalysisCounterIfIdle,
  startAnalysisLockRenewal,
} from '@/core/vortex/deep-analysis/state.ts';
import {
  clearTurnEdits,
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

  describe.skipIf(process.platform === 'win32')('POSIX state permissions', () => {
    const mode = (file: string) => statSync(file).mode & 0o777;

    it('keeps fresh and upgraded databases and SQLite sidecars private', () => {
      const dbPath = config.getVortexAnalysisDbPath();
      const files = [dbPath, dbPath + '-wal', dbPath + '-shm'];
      const check = () => {
        expect(mode(directory)).toBe(0o700);
        expect(files.map(mode)).toEqual([0o600, 0o600, 0o600]);
      };
      withAnalysisState(check);
      chmodSync(directory, 0o755);
      for (const file of files) {
        writeFileSync(file, '', { flag: 'a' });
        chmodSync(file, 0o644);
      }
      withAnalysisState(check);
    });

    it.each(['', '-wal', '-shm'])(
      'never changes permissions through a state.db%s symlink',
      (suffix) => {
        const target = join(directory, 'unrelated');
        writeFileSync(target, '');
        chmodSync(target, 0o644);
        symlinkSync(target, config.getVortexAnalysisDbPath() + suffix);
        expect(() => withAnalysisState(() => undefined)).toThrow(
          'Could not open Vortex analysis state.',
        );
        expect(mode(target)).toBe(0o644);
      },
    );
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

  const session = { agent: 'cursor', session_id: 'chat' };
  const generationId = 'turn';
  const snapshot = () => ({ generationId, edits: readTurnEdits(session, generationId) });
  const acquire = (fingerprint: string, analysisLimit = 3) =>
    acquireAnalysisLock({ ...session, fingerprint, analysisLimit, turn: snapshot() });
  const count = () => withAnalysisState((db) => readAnalysisCounter(db, session)?.analysis_count);

  it('renews an owned lock across a slow turn', () => {
    const clock = spyOn(Date, 'now').mockReturnValue(0);
    const timer = spyOn(globalThis, 'setInterval');
    const { lock } = acquire('slow')!;
    const lease = startAnalysisLockRenewal(lock);
    try {
      const [renew, delay] = timer.mock.calls[0];
      clock.mockReturnValue(Number(delay));
      renew();
      clock.mockReturnValue(lock.lock_expires_at * 1000);
      finishAnalysis(lock, 'stop');
      expect(lease.renew()).toBe(false);
    } finally {
      lease.stop();
      timer.mockRestore();
      clock.mockRestore();
    }
  });

  it('preserves the attempt and late edits when another stop sees a busy generation', () => {
    recordTurnEdit(session, generationId, '/a.ts');
    const first = acquire('a')!;
    recordTurnEdit(session, generationId, '/b.ts');
    expect(acquire('ab')).toBeNull();
    expect(resetAnalysisCounterIfIdle(session, snapshot())).toBe(false);
    finishAnalysis(first.lock, 'continue');
    expect(count()).toBe(1);
    expect(snapshot().edits.map((edit) => edit.path)).toEqual(['/b.ts']);
  });

  it.each(['cached', 'limited'])(
    'consumes an idle %s stop and resets the attempt count',
    (reason) => {
      recordTurnEdit(session, generationId, '/a.ts');
      finishAnalysis(acquire('a')!.lock, 'continue');
      recordTurnEdit(session, generationId, '/a.ts');
      expect(reason === 'cached' ? acquire('a') : acquire('b', 1)).toBeNull();
      expect(count()).toBe(0);
      expect(snapshot().edits).toEqual([]);
    },
  );

  it('deduplicates paths but never consumes a newer revision, even after clearing the turn', () => {
    recordTurnEdit(session, generationId, '/a.ts');
    const first = acquire('a')!;
    recordTurnEdit(session, generationId, '/a.ts');
    finishAnalysis(first.lock, 'failed');
    const next = snapshot();
    expect(next.edits).toHaveLength(1);
    expect(next.edits[0].revision).not.toBe(first.lock.edits[0].revision);
    clearTurnEdits(session, generationId);
    expect(snapshot().edits).toEqual([]);
    recordTurnEdit(session, generationId, '/a.ts');
    expect(resetAnalysisCounterIfIdle(session, next)).toBe(true);
    expect(snapshot().edits).toHaveLength(1);
    expect(resetAnalysisCounterIfIdle(session, snapshot())).toBe(true);
    expect(snapshot().edits).toEqual([]);
  });

  it('isolates the same generation across sessions and rejects a changed lock owner', () => {
    const other = { ...session, session_id: 'other' };
    recordTurnEdit(session, generationId, '/a.ts');
    recordTurnEdit(other, generationId, '/b.ts');
    const first = acquire('a')!;
    const turn = { generationId, edits: readTurnEdits(other, generationId) };
    const second = acquireAnalysisLock({ ...other, fingerprint: 'b', turn, analysisLimit: 3 })!;
    finishAnalysis(second.lock, 'stop');
    expect(readTurnEdits(other, generationId)).toEqual([]);
    withAnalysisState((db) => db.run("UPDATE vortex_analysis_locks SET generation_id = 'changed'"));
    expect(() => finishAnalysis(first.lock, 'stop')).toThrow();
    expect(first.lock.edits).toEqual(snapshot().edits);
  });

  it('expires edits after 24 hours and clears only the aborted generation', () => {
    const clock = spyOn(Date, 'now').mockReturnValue(100_000_000);
    try {
      recordTurnEdit(session, generationId, '/a.ts');
      recordTurnEdit(session, 'other', '/a.ts');
      clearTurnEdits(session, 'other');
      expect(readTurnEdits(session, 'other')).toEqual([]);
      clock.mockReturnValue(100_000_000 + 86_399_000);
      expect(snapshot().edits).toHaveLength(1);
      clock.mockReturnValue(100_000_000 + 86_400_000);
      expect(snapshot().edits).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
});
