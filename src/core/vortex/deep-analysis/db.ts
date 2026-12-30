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

import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  renameSync,
} from 'node:fs';
import { dirname } from 'node:path';

import { Database } from 'bun:sqlite';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import {
  getVortexAnalysisDbPath,
  OWNER_ONLY_DIRECTORY_MODE,
  OWNER_ONLY_FILE_MODE,
} from '@/core/config-constants.ts';
import logger from '@/core/observability/logger.ts';

import { applyAnalysisMigrations } from './migrations.ts';
import { isNonNegativeSafeInteger } from './validation.ts';

const CORRUPTION_ERROR_CODE_PREFIXES = ['SQLITE_NOTADB', 'SQLITE_CORRUPT'];

export const COUNTER_RETENTION_SECONDS = 60 * 60;
export const SUCCESSFUL_ANALYSIS_RETENTION_SECONDS = 60 * 60;
export const LOCK_LEASE_SECONDS = 2 * 60;

export interface AnalysisSession {
  agent: string;
  session_id: string;
}

export interface CounterRow {
  analysis_count: number;
  updated_at: number;
}

export interface SuccessfulAnalysisRow {
  fingerprint: string;
  analyzed_at: number;
}

export interface LockRow {
  fingerprint: string;
  lock_token: string;
  lock_expires_at: number;
  generation_id: string | null;
  agent: string;
  session_id: string;
}

function validateLock(row: LockRow | null): LockRow | null {
  if (!row) return null;
  if (!isNonNegativeSafeInteger(row.lock_expires_at)) {
    throw new CommandFailedError('Invalid Vortex analysis lock.');
  }
  return row;
}

function isCorruptionError(error: unknown): boolean {
  const code = (error as { code?: string }).code ?? '';
  return CORRUPTION_ERROR_CODE_PREFIXES.some((prefix) => code.startsWith(prefix));
}

function closeAnalysisDb(db: Database): void {
  try {
    // Finalize prepared statements so WAL handles can be released on Windows.
    db.close(true);
  } catch (error) {
    logger.debug('Vortex analysis state did not close cleanly', error);
    try {
      db.close();
    } catch (fallbackError) {
      logger.debug('Vortex analysis state fallback close failed', fallbackError);
    }
  }
}

function secureAnalysisPath(path: string, kind: 'directory' | 'database' | 'sidecar'): void {
  const mode = kind === 'directory' ? OWNER_ONLY_DIRECTORY_MODE : OWNER_ONLY_FILE_MODE;
  let flags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
  if (kind === 'directory') flags |= constants.O_DIRECTORY;
  if (kind === 'database') flags |= constants.O_CREAT | constants.O_RDWR;
  let fd: number;
  try {
    fd = openSync(path, flags, mode);
  } catch (error) {
    // SQLite creates and removes sidecars as connections open and close.
    if (kind === 'sidecar' && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (
      stat.uid !== process.geteuid?.() ||
      (kind !== 'directory' && (!stat.isFile() || stat.nlink > 1))
    ) {
      throw new CommandFailedError('Unsafe Vortex analysis state path.');
    }
    if ((stat.mode & 0o777) !== mode) fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
}

function openAndMigrate(dbPath: string): Database {
  const db = new Database(dbPath, { create: true, strict: true });
  try {
    // Must precede journal_mode=WAL so the WAL conversion also waits for locks.
    db.run('PRAGMA busy_timeout = 1000');
    db.run('PRAGMA journal_mode = WAL');
    applyAnalysisMigrations(db);
    return db;
  } catch (error) {
    closeAnalysisDb(db);
    throw error;
  }
}

function quarantineAnalysisFiles(dbPath: string): void {
  const suffix = `corrupted-${Date.now()}`;
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      renameSync(path, `${path}.${suffix}`);
    } catch {}
  }
}

export function openAnalysisDb(): Database {
  try {
    const dbPath = getVortexAnalysisDbPath();
    const directory = dirname(dbPath);
    mkdirSync(directory, { recursive: true, mode: OWNER_ONLY_DIRECTORY_MODE });
    if (process.platform !== 'win32') {
      secureAnalysisPath(directory, 'directory');
      secureAnalysisPath(dbPath, 'database');
      secureAnalysisPath(`${dbPath}-wal`, 'sidecar');
      secureAnalysisPath(`${dbPath}-shm`, 'sidecar');
    }
    try {
      return openAndMigrate(dbPath);
    } catch (error) {
      if (!isCorruptionError(error)) {
        throw error;
      }
      logger.debug('Vortex analysis state corrupted, quarantining', error);
      quarantineAnalysisFiles(dbPath);
      throw error;
    }
  } catch (cause) {
    throw new CommandFailedError('Could not open Vortex analysis state.', { cause });
  }
}

// Finalize statements on close so WAL locks cannot survive until garbage collection.
// Read-then-write operations serialize across CLI processes and always close their handle.
export function withAnalysisState<T>(operation: (db: Database, now: number) => T): T {
  const db = openAnalysisDb();
  try {
    try {
      return db.transaction(() => operation(db, Math.floor(Date.now() / 1000))).immediate();
    } finally {
      closeAnalysisDb(db);
    }
  } catch (cause) {
    throw new CommandFailedError('Could not update Vortex analysis state.', { cause });
  }
}

// Call inside an immediate transaction, preserving counters owned by live locks.
export function expireAnalysisState(db: Database, now: number): void {
  db.prepare<unknown, [number]>('DELETE FROM vortex_analysis_locks WHERE lock_expires_at <= ?').run(
    now,
  );
  db.prepare<unknown, [number]>(
    'DELETE FROM vortex_successful_analyses WHERE analyzed_at <= ?',
  ).run(now - SUCCESSFUL_ANALYSIS_RETENTION_SECONDS);
  db.prepare<unknown, [number]>(
    `DELETE FROM vortex_analysis_counters AS counters WHERE updated_at <= ?
    AND NOT EXISTS (SELECT 1 FROM vortex_analysis_locks AS locks
      WHERE locks.agent = counters.agent AND locks.session_id = counters.session_id)`,
  ).run(now - COUNTER_RETENTION_SECONDS);
}

export function readAnalysisCounter(db: Database, session: AnalysisSession): CounterRow | null {
  const row = db
    .prepare<CounterRow, [string, string]>(
      'SELECT analysis_count, updated_at FROM vortex_analysis_counters WHERE agent = ? AND session_id = ?',
    )
    .get(session.agent, session.session_id);
  if (
    row &&
    (!isNonNegativeSafeInteger(row.analysis_count) || !isNonNegativeSafeInteger(row.updated_at))
  ) {
    throw new CommandFailedError('Invalid Vortex analysis counter.');
  }
  return row;
}

export function readSuccessfulAnalysis(
  db: Database,
  fingerprint: string,
): SuccessfulAnalysisRow | null {
  const row = db
    .prepare<SuccessfulAnalysisRow, [string]>(
      'SELECT fingerprint, analyzed_at FROM vortex_successful_analyses WHERE fingerprint = ?',
    )
    .get(fingerprint);
  if (row && !isNonNegativeSafeInteger(row.analyzed_at)) {
    throw new CommandFailedError('Invalid successful Vortex analysis.');
  }
  return row;
}

export function readAnalysisLock(db: Database, fingerprint: string): LockRow | null {
  return validateLock(
    db
      .prepare<LockRow, [string]>(
        'SELECT fingerprint, lock_token, lock_expires_at, agent, session_id, generation_id FROM vortex_analysis_locks WHERE fingerprint = ?',
      )
      .get(fingerprint),
  );
}

export function hasRunningAnalysesForSession(
  db: Database,
  session: AnalysisSession,
  now: number,
): boolean {
  return (
    db
      .prepare<{ active: number }, [string, string, number]>(
        'SELECT EXISTS(SELECT 1 FROM vortex_analysis_locks WHERE agent = ? AND session_id = ? AND lock_expires_at > ?) AS active',
      )
      .get(session.agent, session.session_id, now)?.active === 1
  );
}

export function tryInsertAnalysisLock(db: Database, lock: LockRow): boolean {
  const result = db
    .prepare(
      `INSERT INTO vortex_analysis_locks
    (fingerprint, lock_token, lock_expires_at, agent, session_id, generation_id)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (fingerprint) DO NOTHING
    ON CONFLICT (agent, session_id, generation_id) WHERE generation_id IS NOT NULL DO NOTHING`,
    )
    .run(
      lock.fingerprint,
      lock.lock_token,
      lock.lock_expires_at,
      lock.agent,
      lock.session_id,
      lock.generation_id,
    );
  return result.changes === 1;
}

export function writeAnalysisCounter(
  db: Database,
  session: AnalysisSession,
  count: number,
  now: number,
): void {
  db.prepare<unknown, [string, string, number, number]>(
    `INSERT INTO vortex_analysis_counters (agent, session_id, analysis_count, updated_at)
    VALUES (?, ?, ?, ?) ON CONFLICT (agent, session_id)
    DO UPDATE SET analysis_count = excluded.analysis_count, updated_at = excluded.updated_at`,
  ).run(session.agent, session.session_id, count, now);
}

export function resetAnalysisCounter(db: Database, session: AnalysisSession, now: number): void {
  db.prepare<unknown, [number, string, string]>(
    `UPDATE vortex_analysis_counters SET analysis_count = 0, updated_at = ?
    WHERE agent = ? AND session_id = ?`,
  ).run(now, session.agent, session.session_id);
}

/** Reject completion if ownership changed or the two-minute lease expired; return the session counter. */
export function validateAnalysisLockOwnership(
  db: Database,
  lock: LockRow,
  now: number,
): CounterRow {
  const row = readAnalysisLock(db, lock.fingerprint);
  const counter = readAnalysisCounter(db, lock);
  if (
    row?.lock_token !== lock.lock_token ||
    row.agent !== lock.agent ||
    row.session_id !== lock.session_id ||
    row.generation_id !== lock.generation_id ||
    row.lock_expires_at <= now ||
    !counter ||
    counter.analysis_count < 1
  ) {
    throw new CommandFailedError('Vortex analysis lock is no longer owned by this run.');
  }
  return counter;
}

export function recordSuccessfulAnalysis(db: Database, fingerprint: string, now: number): void {
  db.prepare<unknown, [string, number]>(
    `INSERT INTO vortex_successful_analyses (fingerprint, analyzed_at) VALUES (?, ?)
      ON CONFLICT (fingerprint) DO UPDATE SET analyzed_at = excluded.analyzed_at`,
  ).run(fingerprint, now);
}

export function deleteAnalysisLock(db: Database, fingerprint: string): void {
  db.prepare<unknown, [string]>('DELETE FROM vortex_analysis_locks WHERE fingerprint = ?').run(
    fingerprint,
  );
}
