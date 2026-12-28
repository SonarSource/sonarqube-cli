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

import { randomUUID } from 'node:crypto';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import logger from '@/core/observability/logger.ts';

import {
  type AnalysisSession,
  deleteAnalysisLock,
  expireAnalysisState,
  hasRunningAnalysesForSession,
  insertAnalysisLock,
  LOCK_LEASE_SECONDS,
  type LockRow,
  readAnalysisCounter,
  readAnalysisLock,
  readSuccessfulAnalysis,
  recordSuccessfulAnalysis,
  resetAnalysisCounter,
  validateAnalysisLockOwnership,
  withAnalysisState,
  writeAnalysisCounter,
} from './db.ts';
import { isNonEmptyString, isNonNegativeSafeInteger } from './validation.ts';

export type { AnalysisSession, LockRow } from './db.ts';

export interface AcquireAnalysisLockOptions extends AnalysisSession {
  fingerprint: string;
  /** Additional scope lock key (e.g. a turn generation) acquired atomically alongside `fingerprint`. */
  scopeLockKey?: string;
  analysisLimit: number;
}

export interface AcquiredAnalysisLock extends LockRow {
  /** Additional lock keys held under the same `lock_token` and released atomically on finish. */
  extraLockKeys?: readonly string[];
}

export type AnalysisLockResult = { lock: AcquiredAnalysisLock } | null;

type AnalysisOutcome = 'continue' | 'stop' | 'failed';

function assertSession(session: AnalysisSession): void {
  if (!isNonEmptyString(session.agent) || !isNonEmptyString(session.session_id)) {
    throw new CommandFailedError('Vortex analysis requires an agent and session ID.');
  }
}

function assertLock(lock: AcquiredAnalysisLock): void {
  assertSession(lock);
  if (
    !isNonEmptyString(lock.fingerprint) ||
    !isNonEmptyString(lock.lock_token) ||
    lock.extraLockKeys?.some((key) => !isNonEmptyString(key))
  ) {
    throw new CommandFailedError('Invalid Vortex analysis lock.');
  }
}

function allLockKeys(lock: AcquiredAnalysisLock): string[] {
  return lock.extraLockKeys?.length
    ? [lock.fingerprint, ...lock.extraLockKeys]
    : [lock.fingerprint];
}

/** Returns null when cached, in flight, or at the analysis limit. */
export function acquireAnalysisLock(options: AcquireAnalysisLockOptions): AnalysisLockResult {
  assertSession(options);
  if (
    !isNonEmptyString(options.fingerprint) ||
    (options.scopeLockKey !== undefined && !isNonEmptyString(options.scopeLockKey)) ||
    !isNonNegativeSafeInteger(options.analysisLimit) ||
    options.analysisLimit < 1
  ) {
    throw new CommandFailedError(
      'Vortex analysis requires a fingerprint and a positive analysis limit.',
    );
  }
  const extraLockKeys =
    options.scopeLockKey && options.scopeLockKey !== options.fingerprint
      ? [options.scopeLockKey]
      : undefined;
  const lockKeys = extraLockKeys ? [options.fingerprint, ...extraLockKeys] : [options.fingerprint];
  return withAnalysisState((db, now) => {
    expireAnalysisState(db, now);
    const counter = readAnalysisCounter(db, options);
    const successful = readSuccessfulAnalysis(db, options.fingerprint);
    const hasExistingLock = lockKeys.some((key) => readAnalysisLock(db, key) !== null);
    if (
      hasRunningAnalysesForSession(db, options, now) &&
      (!counter || counter.analysis_count < 1)
    ) {
      throw new CommandFailedError('Invalid Vortex analysis counter for active analyses.');
    }
    if (successful || hasExistingLock) return null;
    const count = counter?.analysis_count ?? 0;
    if (count >= options.analysisLimit) return null;
    const lock: AcquiredAnalysisLock = {
      agent: options.agent,
      session_id: options.session_id,
      fingerprint: options.fingerprint,
      lock_token: randomUUID(),
      lock_expires_at: now + LOCK_LEASE_SECONDS,
      ...(extraLockKeys ? { extraLockKeys } : {}),
    };
    for (const key of lockKeys) {
      insertAnalysisLock(db, { ...lock, fingerprint: key });
    }
    writeAnalysisCounter(db, options, count + 1, now);
    return { lock };
  });
}

export function finishAnalysis(lock: AcquiredAnalysisLock, outcome: AnalysisOutcome): void {
  assertLock(lock);
  const lockKeys = allLockKeys(lock);
  withAnalysisState((db, now) => {
    let counter = validateAnalysisLockOwnership(db, lock, now);
    for (const key of lock.extraLockKeys ?? []) {
      counter = validateAnalysisLockOwnership(db, { ...lock, fingerprint: key }, now);
    }
    if (outcome !== 'failed') recordSuccessfulAnalysis(db, lock.fingerprint, now);
    for (const key of lockKeys) {
      deleteAnalysisLock(db, key);
    }
    expireAnalysisState(db, now);
    // Preserve the counter while iterating or while another analysis runs in this session.
    const reset = outcome !== 'continue' && !hasRunningAnalysesForSession(db, lock, now);
    writeAnalysisCounter(db, lock, reset ? 0 : counter.analysis_count, now);
  });
}

/**
 * Call when the hook allows stopping without analysis (no project/changes, cached, or limit).
 * Returns false if another analysis is running or resetting fails.
 */
export function resetAnalysisCounterIfIdle(session: AnalysisSession): boolean {
  try {
    assertSession(session);
    return withAnalysisState((db, now) => {
      expireAnalysisState(db, now);
      const counter = readAnalysisCounter(db, session);
      if (hasRunningAnalysesForSession(db, session, now)) {
        if (!counter || counter.analysis_count < 1) {
          throw new CommandFailedError('Invalid Vortex analysis counter for active analyses.');
        }
        return false;
      }
      resetAnalysisCounter(db, session, now);
      return true;
    });
  } catch (error) {
    logger.debug('Vortex analysis counter reset failed', error);
    return false;
  }
}
