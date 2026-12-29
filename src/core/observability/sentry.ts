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

import { homedir } from 'node:os';

import type { ErrorEvent, EventHint } from '@sentry/bun';
import * as Sentry from '@sentry/bun';

import { CliErrorBase } from '@/core/errors.ts';
import { buildRequest, fetchAuthenticated } from '@/core/server/fetch.ts';
import { sonarEndpointOf } from '@/core/server/sonar-base-urls.ts';
import { resolveTelemetryEgress } from '@/core/telemetry/egress.ts';
import { isTelemetryEnabled } from '@/core/telemetry/enabled.ts';
import { getOrCreateUserId } from '@/core/telemetry/user.ts';

import { SENTRY_DSN, SENTRY_FLUSH_TIMEOUT_MS } from '../config-constants.ts';

export const ENABLED_INTEGRATIONS = new Set([
  'EventFilters',
  'FunctionToString',
  'LinkedErrors',
  'Dedupe',
  'RequestData',
  'NodeSystemError',
  'ConversationId',
  'Console',
  'Http',
  'Fetch',
  'OnUncaughtException',
  'OnUnhandledRejection',
  'ContextLines',
  'Context',
  'Modules',
  'ProcessSession',
  'BunServer',
  'BunHttpServer',
]);

/**
 * Initialize Sentry if the user has opted in and egress is not off.
 *
 * Error reporting has no switch of its own: `telemetry.enabled` governs both.
 */
export function initSentry(): void {
  const egress = resolveTelemetryEgress();
  if (!isTelemetryEnabled() || egress.kind === 'off') return;

  const environment = process.env.SONARSOURCE_DOGFOODING === '1' ? 'dogfood' : 'production';

  Sentry.init({
    dsn: egress.kind === 'production' ? SENTRY_DSN : `http://test@127.0.0.1:${egress.port}/1`,
    environment,
    release: process.env.SONARQUBE_CLI_VERSION,
    integrations: (integrations) =>
      integrations.filter(({ name }) => ENABLED_INTEGRATIONS.has(name)),
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
        response: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
      },
      httpBodies: [],
      urlQueryParams: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user'] },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      graphQL: { document: false, variables: false },
    },
    beforeSend: scrubPii,
    transport: createSentryTransport,
  });

  Sentry.setUser({ id: getOrCreateUserId() });
}

/**
 * Bounds a single envelope upload. `SENTRY_FLUSH_TIMEOUT_MS` only stops us waiting; it does
 * not cancel the request, so without this a stalled endpoint keeps the process alive after
 * the command has finished. Longer than the flush window so a slow proxy handshake still
 * completes, short enough that nothing lingers noticeably.
 *
 * Declared here rather than in `config-constants.ts` with the other Sentry values, because
 * that file carries a pre-existing secrets finding with no working suppression (CLI-1140),
 * which makes any change to it fail the pre-commit scan.
 */
const SENTRY_REQUEST_TIMEOUT_MS = 2_000;

function createSentryTransport(
  options: Parameters<NonNullable<Sentry.BunOptions['transport']>>[0],
) {
  return Sentry.createTransport(options, async (request) => {
    const response = await fetchAuthenticated(options.url, {
      // buildRequest is what attaches the abort signal, and using it here keeps this call
      // site consistent with every other one. The body is assigned separately because an
      // envelope can be a Uint8Array, which buildRequest's signature does not describe.
      ...buildRequest('POST', options.headers ?? {}, SENTRY_REQUEST_TIMEOUT_MS, undefined),
      body: request.body,
    });

    return {
      statusCode: response.status,
      headers: {
        'retry-after': response.headers.get('Retry-After'),
        'x-sentry-rate-limits': response.headers.get('X-Sentry-Rate-Limits'),
      },
    };
  });
}

export function reportUnexpectedError(error: Error): void {
  if (!(error instanceof CliErrorBase)) {
    Sentry.captureException(error);
  }
}

/**
 * Flush pending Sentry events, but only if a client was initialized.
 */
export async function flushSentry(): Promise<void> {
  if (Sentry.getClient()) {
    await Sentry.flush(SENTRY_FLUSH_TIMEOUT_MS);
  }
}

/**
 * Strip what can identify the user before the event is transmitted: the host name, the home
 * directory, which becomes '~', requested URLs, of which only SonarQube endpoints are kept, and
 * error messages that can quote paths or input.
 */
function scrubPii(event: ErrorEvent, hint: EventHint): ErrorEvent {
  delete event.server_name;
  scrubErrorDetails(event, withCauses(hint.originalException));
  for (const { data } of event.breadcrumbs ?? []) {
    if (data) scrubRequestUrl(data);
  }
  scrubStrings(event, (s) => s.replaceAll(homedir(), '~'));
  return event;
}

function withCauses(error: unknown): Error[] {
  const errors: Error[] = [];
  for (let current = error; current instanceof Error; current = current.cause) {
    if (errors.includes(current)) break;
    errors.push(current);
  }
  return errors;
}

function scrubErrorDetails(event: ErrorEvent, errors: Error[]): void {
  const safeMessages = new Set(errors.filter(hasSafeMessage).map(({ message }) => message));
  for (const exception of event.exception?.values ?? []) {
    if (exception.value !== undefined && !safeMessages.has(exception.value)) {
      delete exception.value;
    }
  }

  // Sentry copies every property of a system error here, including the arguments of a failed process.
  delete event.contexts?.node_system_error;
  const code = errors.map(errorCode).find((code) => code !== undefined);
  if (code !== undefined) {
    event.tags = { ...event.tags, error_code: code };
  }
}

const ENGINE_ERRORS = [TypeError, RangeError, ReferenceError];

/** The engine's own messages name only code, except those with a `code`, such as ERR_INVALID_URL. */
function hasSafeMessage(error: Error): boolean {
  return ENGINE_ERRORS.some((type) => error instanceof type) && !('code' in error);
}

function errorCode(error: Error): string | undefined {
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && /^\w+$/.test(code) ? code : undefined;
}

function scrubRequestUrl(data: Record<string, unknown>): void {
  delete data['url.query'];
  delete data['url.fragment'];
  if (typeof data.url === 'string') {
    data.url = sonarEndpointOf(data.url);
  }
}

/**
 * Recursively walk an object and apply scrub() to every string value in place.
 */
function scrubStrings(node: unknown, scrub: (s: string) => string): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      if (typeof node[i] === 'string') {
        node[i] = scrub(node[i] as string);
      } else {
        scrubStrings(node[i], scrub);
      }
    }
  } else if (node !== null && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (typeof obj[key] === 'string') {
        obj[key] = scrub(obj[key]);
      } else {
        scrubStrings(obj[key], scrub);
      }
    }
  }
}
