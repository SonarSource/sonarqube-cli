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

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { NetworkConfigError } from '@/core/errors.ts';
import { RateLimitError, ServiceUnavailableError, TransportError } from '@/core/server/errors.ts';
import { SonarHttpClient } from '@/core/server/http-client.ts';
import {
  defaultRetryPolicy,
  parseRetryAfterMs,
  type RetryNotice,
  type RetryPolicy,
} from '@/core/server/retry.ts';

import { fakeResponse, lastFetchInit } from '../../helpers/mock-fetch.ts';

const ENDPOINT = '/api/components/search';

function networkError(code: string): Error {
  return Object.assign(new TypeError(code), { code });
}

describe('read retries', () => {
  let fetchSpy: ReturnType<typeof spyOn>;
  let notices: RetryNotice[];

  beforeEach(() => {
    notices = [];
    fetchSpy = spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  function plainClient(): SonarHttpClient {
    return new SonarHttpClient('https://sonarqube.example.com', 'token');
  }

  function retryingClient(overrides: Partial<RetryPolicy> = {}): SonarHttpClient {
    return new SonarHttpClient('https://sonarqube.example.com', 'token', {
      ...defaultRetryPolicy(),
      baseDelayMs: 0,
      onRetry: (notice) => notices.push(notice),
      ...overrides,
    });
  }

  function answer(...outcomes: Array<number | Error | Response>): void {
    for (const outcome of outcomes) {
      if (outcome instanceof Error) fetchSpy.mockRejectedValueOnce(outcome);
      else if (typeof outcome === 'number')
        fetchSpy.mockResolvedValueOnce(fakeResponse({ ok: true }, { status: outcome }));
      else fetchSpy.mockResolvedValueOnce(outcome);
    }
  }

  it.each([408, 429, 500, 502, 503])('recovers from one HTTP %d', async (status) => {
    answer(status, 200);

    expect((await retryingClient().get(ENDPOINT)).isOk()).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(notices).toEqual([{ status, nextAttempt: 2, maxAttempts: 3, delayMs: 0 }]);
  });

  it.each([networkError('ECONNREFUSED'), networkError('ECONNRESET')])(
    'recovers from a transient network failure: %p',
    async (error) => {
      answer(error, 200);

      expect((await retryingClient().get(ENDPOINT)).isOk()).toBe(true);
      expect(notices[0]?.status).toBeUndefined();
    },
  );

  it.each([400, 401, 403, 404, 504])('does not retry HTTP %d', async (status) => {
    answer(status, 200);

    expect((await retryingClient().get(ENDPOINT)).isErr()).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    networkError('ENOTFOUND'),
    networkError('DEPTH_ZERO_SELF_SIGNED_CERT'),
    networkError('EPROTO'),
    new NetworkConfigError('invalid proxy URL'),
    new TransportError('too many redirects'),
  ])('does not retry a permanent network failure: %p', async (error) => {
    answer(error, 200);

    expect((await retryingClient().get(ENDPOINT)).isErr()).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reports the last error once the attempts are used up', async () => {
    answer(500, networkError('ECONNRESET'), 503, 200);

    const result = await retryingClient().get(ENDPOINT);

    expect(result._unsafeUnwrapErr()).toBeInstanceOf(ServiceUnavailableError);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('doubles the delay with at most 50% jitter', async () => {
    const random = spyOn(Math, 'random').mockReturnValue(0);
    try {
      answer(503, 503, 200);
      await retryingClient({ baseDelayMs: 4 }).get(ENDPOINT);
      random.mockReturnValue(1);
      answer(503, 503, 200);
      await retryingClient({ baseDelayMs: 4 }).get(ENDPOINT);
    } finally {
      random.mockRestore();
    }

    expect(notices.map(({ delayMs }) => delayMs)).toEqual([2, 4, 6, 12]);
  });

  it('waits for Retry-After instead of the computed delay', async () => {
    answer(fakeResponse({}, { status: 429, headers: { 'Retry-After': '1' } }), 200);
    const start = performance.now();

    expect((await retryingClient().get(ENDPOINT)).isOk()).toBe(true);
    expect(notices[0]?.delayMs).toBe(1000);
    expect(performance.now() - start).toBeGreaterThanOrEqual(950);
  });

  it('fails right away when Retry-After exceeds the longest allowed delay', async () => {
    answer(fakeResponse({}, { status: 429, headers: { 'Retry-After': '11' } }), 200);

    const result = await retryingClient().get(ENDPOINT);

    expect(result._unsafeUnwrapErr()).toBeInstanceOf(RateLimitError);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('fails right away when less than a second would remain after the wait', async () => {
    answer(fakeResponse({}, { status: 429, headers: { 'Retry-After': '4' } }), 200);

    const result = await retryingClient().getSafe(ENDPOINT, undefined, 4_500);

    expect(result._unsafeUnwrap().response.status).toBe(429);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('does not retry a request that used up its timeout', async () => {
    fetchSpy.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason as Error);
          });
        }),
    );

    const result = await retryingClient().getSafe(ENDPOINT, undefined, 200);

    expect(result._unsafeUnwrapErr()).toBeInstanceOf(TransportError);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('still sends the retry when the wait took longer than planned', async () => {
    const now = spyOn(Date, 'now').mockReturnValue(0);
    try {
      answer(503, 200);
      const result = await retryingClient({
        onRetry: () => now.mockReturnValue(5_001),
      }).getSafe(ENDPOINT, undefined, 5_000);

      expect(result._unsafeUnwrap().response.status).toBe(200);
    } finally {
      now.mockRestore();
    }
  });

  it('discards the failed response before the wait, even when that fails', async () => {
    let discarded = false;
    const body = new ReadableStream({
      cancel: () => {
        discarded = true;
        return Promise.reject(new Error('connection dropped'));
      },
    });
    answer(new Response(body, { status: 503, headers: { 'Retry-After': '1' } }), 200);

    const result = retryingClient().get(ENDPOINT);
    await Bun.sleep(200);

    expect(discarded).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((await result).isOk()).toBe(true);
  });

  it.each(['refused', 'reset'])('recognizes a real %s connection', async (kind) => {
    fetchSpy.mockRestore();
    const listener = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data: (socket) => {
          socket.terminate();
        },
      },
    });
    const url = `http://127.0.0.1:${listener.port}`;
    if (kind === 'refused') listener.stop(true);
    try {
      const client = new SonarHttpClient(url, 'token', {
        ...defaultRetryPolicy(),
        baseDelayMs: 0,
        onRetry: (notice) => notices.push(notice),
      });
      expect((await client.get(ENDPOINT)).isErr()).toBe(true);
      expect(notices).toHaveLength(2);
    } finally {
      listener.stop(true);
    }
  });

  it('sends one request without a policy', async () => {
    answer(503, 200);

    expect((await plainClient().get(ENDPOINT)).isErr()).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('never retries writes', async () => {
    answer(503, 200);

    expect((await retryingClient().post(ENDPOINT, {})).isErr()).toBe(true);
    expect(lastFetchInit(fetchSpy).method).toBe('POST');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('parseRetryAfterMs', () => {
  it.each([
    ['0', 0],
    ['7', 7000],
    ['-1', undefined],
    ['Wed, 21 Oct 2026 07:28:00 GMT', undefined],
  ])('reads %p as %p', (value, expected) => {
    expect(parseRetryAfterMs(new Headers({ 'Retry-After': value }))).toBe(expected);
  });

  it('is undefined without the header', () => {
    expect(parseRetryAfterMs(new Headers())).toBeUndefined();
  });
});
