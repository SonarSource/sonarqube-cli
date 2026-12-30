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

// Retry policy for read requests, following the company-wide retry contract for HTTP clients.
// 504 is left out on purpose: the gateway already waited, so a retry multiplies the latency.

import { setTimeout as delay } from 'node:timers/promises';

import { getServerRetryBaseDelayMs } from '@/core/config-constants.ts';
import logger from '@/core/observability/logger.ts';
import {
  HTTP_STATUS_BAD_GATEWAY,
  HTTP_STATUS_INTERNAL_SERVER_ERROR,
  HTTP_STATUS_REQUEST_TIMEOUT,
  HTTP_STATUS_SERVICE_UNAVAILABLE,
  HTTP_STATUS_TOO_MANY_REQUESTS,
} from '@/core/server/http-constants.ts';

const DEFAULT_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([
  HTTP_STATUS_REQUEST_TIMEOUT,
  HTTP_STATUS_TOO_MANY_REQUESTS,
  HTTP_STATUS_INTERNAL_SERVER_ERROR,
  HTTP_STATUS_BAD_GATEWAY,
  HTTP_STATUS_SERVICE_UNAVAILABLE,
]);

const RETRYABLE_NETWORK_ERROR_CODES = new Set<unknown>([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
]);

const JITTER_RATIO = 0.5;

export interface RetryNotice {
  /** Absent when no response was received. */
  status?: number;
  nextAttempt: number;
  maxAttempts: number;
  delayMs: number;
}

export interface RetryPolicy {
  /** Including the first attempt. */
  maxAttempts: number;
  baseDelayMs: number;
  /** A longer `Retry-After` is not waited for: the failure is reported right away. */
  maxDelayMs: number;
  /** Cuts one hanging attempt short, so that time is left for another. */
  attemptTimeoutMs?: number;
  retryableStatuses: ReadonlySet<number>;
  onRetry?: (notice: RetryNotice) => void;
}

export function defaultRetryPolicy(): RetryPolicy {
  return {
    maxAttempts: 3,
    baseDelayMs: getServerRetryBaseDelayMs(),
    maxDelayMs: 10_000,
    retryableStatuses: DEFAULT_RETRYABLE_STATUSES,
  };
}

/** The delay asked for by a numeric `Retry-After`; HTTP dates are not supported. */
export function parseRetryAfterMs(headers: Headers): number | undefined {
  const value = headers.get('Retry-After')?.trim();
  return value && /^\d+$/.test(value) ? Number(value) * 1000 : undefined;
}

type Outcome = { response: Response } | { error: unknown };

/**
 * Runs `send` until it succeeds, fails permanently or exhausts the policy, then returns the last
 * response or throws the last error unchanged. `timeoutMs` covers every attempt and every wait.
 */
export async function sendWithRetry(
  send: (timeoutMs: number) => Promise<Response>,
  timeoutMs: number,
  policy: RetryPolicy,
): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let remainingMs = timeoutMs;

  for (let attempt = 1; ; attempt++) {
    const outcome = await settle(send(Math.min(policy.attemptTimeoutMs ?? timeoutMs, remainingMs)));

    const delayMs = isRetryable(outcome, policy)
      ? retryDelayMs(outcome, attempt, policy)
      : undefined;
    if (
      delayMs === undefined ||
      attempt >= policy.maxAttempts ||
      Date.now() + delayMs >= deadline
    ) {
      return unwrap(outcome);
    }

    const status = 'response' in outcome ? outcome.response.status : undefined;
    const nextAttempt = attempt + 1;
    logger.warn(
      `SonarQube GET failed (${status ?? 'no response'}), attempt ${attempt} of ${policy.maxAttempts}, retrying in ${delayMs} ms`,
    );
    policy.onRetry?.({ status, nextAttempt, maxAttempts: policy.maxAttempts, delayMs });

    await delay(delayMs);

    remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return unwrap(outcome);
    if ('response' in outcome) discardBody(outcome.response);
  }
}

async function settle(request: Promise<Response>): Promise<Outcome> {
  try {
    return { response: await request };
  } catch (error) {
    return { error };
  }
}

function unwrap(outcome: Outcome): Response {
  if ('error' in outcome) throw outcome.error;
  return outcome.response;
}

function discardBody(response: Response): void {
  response.body?.cancel().catch((error: unknown) => {
    logger.debug('Could not discard the body of a failed response', error);
  });
}

function isRetryable(outcome: Outcome, { retryableStatuses }: RetryPolicy): boolean {
  if ('response' in outcome) return retryableStatuses.has(outcome.response.status);
  const { error } = outcome;
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'TimeoutError' ||
    RETRYABLE_NETWORK_ERROR_CODES.has((error as NodeJS.ErrnoException).code)
  );
}

function retryDelayMs(
  outcome: Outcome,
  attempt: number,
  { baseDelayMs, maxDelayMs }: RetryPolicy,
): number | undefined {
  const requestedMs =
    'response' in outcome ? parseRetryAfterMs(outcome.response.headers) : undefined;
  if (requestedMs !== undefined) return requestedMs <= maxDelayMs ? requestedMs : undefined;

  const jitter = 1 - JITTER_RATIO + Math.random() * 2 * JITTER_RATIO;
  return Math.min(Math.round(baseDelayMs * 2 ** (attempt - 1) * jitter), maxDelayMs);
}
