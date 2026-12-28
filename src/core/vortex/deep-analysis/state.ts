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

import { createHash, randomUUID } from 'node:crypto';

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
import { consumeTurnEdits, type TurnEditSnapshot } from './turn-edits.ts';
import { isNonEmptyString, isNonNegativeSafeInteger } from './validation.ts';

export type { AnalysisSession, LockRow } from './db.ts';

export interface AcquireAnalysisLockOptions extends AnalysisSession {
  fingerprint: string;
  turn?: TurnEditSnapshot;
  analysisLimit: number;
}

export interface AcquiredAnalysisLock extends LockRow {
  turn?: TurnEditSnapshot;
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
    (lock.turn && !isNonEmptyString(lock.turn.generationId))
  ) {
    throw new CommandFailedError('Invalid Vortex analysis lock.');
  }
}

// The prefix keeps session-local generations disjoint from global content fingerprints.
function generationLockKey(session: AnalysisSession, turn?: TurnEditSnapshot): string | undefined {
  if (!turn) return undefined;
  const digest = createHash('sha256')
    .update(JSON.stringify([session.agent, session.session_id, turn.generationId]))
    .digest('hex');
  return `generation:${digest}`;
}

function assertOptions(options: AcquireAnalysisLockOptions): void {
  assertSession(options);
  if (
    !isNonEmptyString(options.fingerprint) ||
    (options.turn && !isNonEmptyString(options.turn.generationId)) ||
    !isNonNegativeSafeInteger(options.analysisLimit) ||
    options.analysisLimit < 1
  ) {
    throw new CommandFailedError(
      'Vortex analysis requires a fingerprint and a positive analysis limit.',
    );
  }
}

/** A rejected stop may consume its edits only if its session was idle at rejection. */
export function acquireAnalysisLock(options: AcquireAnalysisLockOptions): AnalysisLockResult {
  assertOptions(options);
  const { fingerprint, turn } = options;
  const generationKey = generationLockKey(options, turn);
  return withAnalysisState((db, now) => {
    expireAnalysisState(db, now);
    const count = readAnalysisCounter(db, options)?.analysis_count ?? 0;
    const active = hasRunningAnalysesForSession(db, options, now);
    if (active && count < 1) {
      throw new CommandFailedError('Invalid Vortex analysis counter for active analyses.');
    }
    const cached = readSuccessfulAnalysis(db, fingerprint);
    const locked =
      readAnalysisLock(db, fingerprint) || (generationKey && readAnalysisLock(db, generationKey));
    if (cached || locked || count >= options.analysisLimit) {
      if (!active) {
        resetAnalysisCounter(db, options, now);
        if (turn) consumeTurnEdits(db, options, turn);
      }
      return null;
    }
    const lock: AcquiredAnalysisLock = {
      agent: options.agent,
      session_id: options.session_id,
      fingerprint,
      lock_token: randomUUID(),
      lock_expires_at: now + LOCK_LEASE_SECONDS,
      turn,
    };
    insertAnalysisLock(db, lock);
    if (generationKey) insertAnalysisLock(db, { ...lock, fingerprint: generationKey });
    writeAnalysisCounter(db, options, count + 1, now);
    return { lock };
  });
}

export function finishAnalysis(lock: AcquiredAnalysisLock, outcome: AnalysisOutcome): void {
  assertLock(lock);
  const generationKey = generationLockKey(lock, lock.turn);
  withAnalysisState((db, now) => {
    const counter = validateAnalysisLockOwnership(db, lock, now, generationKey);
    if (outcome !== 'failed') recordSuccessfulAnalysis(db, lock.fingerprint, now);
    deleteAnalysisLock(db, lock.fingerprint);
    if (generationKey) deleteAnalysisLock(db, generationKey);
    if (lock.turn) consumeTurnEdits(db, lock, lock.turn);
    expireAnalysisState(db, now);
    // Preserve the counter while iterating or while another analysis runs in this session.
    const reset = outcome !== 'continue' && !hasRunningAnalysesForSession(db, lock, now);
    writeAnalysisCounter(db, lock, reset ? 0 : counter.analysis_count, now);
  });
}

/**
 * Call when the hook allows stopping before attempting to acquire a lock.
 * Returns false if another analysis is running or resetting fails.
 */
export function resetAnalysisCounterIfIdle(
  session: AnalysisSession,
  turn?: TurnEditSnapshot,
): boolean {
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
      if (turn?.edits.length) consumeTurnEdits(db, session, turn);
      return true;
    });
  } catch (error) {
    logger.debug('Vortex analysis counter reset failed', error);
    return false;
  }
}
