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

// Low-level HTTP transport for the SonarQube APIs.
//
// This is the only place that knows about headers, timeouts, request bodies and how a
// non-2xx response becomes a typed error. Everything above it — the per-domain API
// wrappers — is written in terms of `get` / `post` and lives next to its callers.

import { NetworkConfigError } from '@/core/errors.ts';
import { errAsync, okAsync, ResultAsync } from '@/core/result.ts';
import {
  HTTP_STATUS_BAD_REQUEST,
  HTTP_STATUS_FORBIDDEN,
  HTTP_STATUS_INTERNAL_SERVER_ERROR,
  HTTP_STATUS_NO_CONTENT,
  HTTP_STATUS_NOT_FOUND,
  HTTP_STATUS_PAYLOAD_TOO_LARGE,
  HTTP_STATUS_SERVICE_UNAVAILABLE,
  HTTP_STATUS_TOO_MANY_REQUESTS,
} from '@/core/server/http-constants.ts';
import type { Console } from '@/core/ui/console.ts';

import { version as VERSION } from '../../../package.json';
import logger from '../observability/logger.ts';
import {
  AccessDeniedError,
  BadRequestError,
  ForbiddenApiError,
  type HttpClientError,
  RateLimitError,
  RequestPayloadTooLargeError,
  type RequestPayloadTooLargeMeta,
  ServerError,
  ServiceUnavailableError,
  TransportError,
  UnexpectedApiError,
} from './errors.ts';
import { buildRequest, fetchAuthenticated } from './fetch.ts';
import { parseRetryAfterMs, type RetryPolicy, sendWithRetry } from './retry.ts';
import { rememberSonarBaseUrl } from './sonar-base-urls.ts';
import {
  isSonarQubeCloud,
  normalizeCloudV2Endpoint,
  resolveFromEndpoint,
} from './sonarcloud-region.ts';

const GET_REQUEST_TIMEOUT_MS = 30000; // 30 seconds
const POST_REQUEST_TIMEOUT_MS = 60000; // 60 seconds for analysis

export const GENERIC_HTTP_METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] as const;
export const METHODS_WITH_BODY = new Set<HttpMethod>(['POST', 'PATCH', 'PUT']);
export type HttpMethod = (typeof GENERIC_HTTP_METHODS)[number];
export type QueryParams = Record<string, string | number | boolean>;

/** A GET response together with its parsed body, which is absent on a non-2xx status. */
export interface SafeGetResult<T> {
  response: Response;
  value: T | undefined;
}

export class SonarHttpClient {
  private readonly serverURL: string;
  public readonly isCloud: boolean;
  private readonly token: string;
  private readonly readRetryPolicy?: RetryPolicy;

  constructor(serverURL: string, token: string, readRetryPolicy?: RetryPolicy) {
    this.serverURL = serverURL.replace(/\/$/, ''); // Remove trailing slash
    this.token = token;
    this.isCloud = isSonarQubeCloud(serverURL);
    this.readRetryPolicy = readRetryPolicy;
  }

  /**
   * A client for the same connection whose JSON GET requests are retried on transient failures.
   * Retries are opt-in because hooks and telemetry must stay fast.
   */
  withReadRetry(policy: RetryPolicy): SonarHttpClient {
    return new SonarHttpClient(this.serverURL, this.token, policy);
  }

  /** The connection URL without a trailing slash, for links shown to the user. */
  get baseUrl(): string {
    return this.serverURL;
  }

  /**
   * The API host serving `endpoint`. On Cloud several endpoint families live on a
   * region-specific host rather than on the connection URL; on Server it is the
   * connection URL itself. HTTP methods use it as their default host.
   */
  private apiHostFor(endpoint: string): string {
    const baseUrl = resolveFromEndpoint(this.serverURL, endpoint);
    rememberSonarBaseUrl(baseUrl);
    return baseUrl;
  }

  /** Streaming protocols own response parsing and supply their session cancellation signal. */
  requestRaw(endpoint: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(this.commonHeaders());
    new Headers(init.headers).forEach((value, key) => {
      headers.set(key, value);
    });
    headers.set('Authorization', `Bearer ${this.token}`);
    return fetchAuthenticated(`${this.apiHostFor(endpoint)}${endpoint}`, { ...init, headers });
  }

  private commonHeaders(contentType?: 'json' | 'form'): Record<string, string> {
    const headers: Record<string, string> = {
      'User-Agent': `sonarqube-cli/${VERSION}`,
      Accept: 'application/json',
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (contentType === 'form') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (contentType === 'json') {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  /** Returns the typed error for a non-2xx response, or `undefined` when `response.ok`. */
  private async buildStatusError(
    response: Response,
    method: HttpMethod,
  ): Promise<HttpClientError | undefined> {
    if (response.ok) return undefined;

    // Status-specific typed errors apply regardless of HTTP method.
    if (response.status === HTTP_STATUS_TOO_MANY_REQUESTS) {
      return new RateLimitError(undefined, parseRetryAfterMs(response.headers));
    }
    if (response.status === HTTP_STATUS_SERVICE_UNAVAILABLE) {
      return new ServiceUnavailableError(undefined, parseRetryAfterMs(response.headers));
    }
    const sendsJson = METHODS_WITH_BODY.has(method);
    if (sendsJson && response.status === HTTP_STATUS_BAD_REQUEST) {
      return await parseBadRequestError(response, this.isCloud);
    }
    if (method === 'POST' && response.status === HTTP_STATUS_PAYLOAD_TOO_LARGE) {
      return await parseRequestPayloadTooLargeError(response);
    }
    if ((sendsJson || method === 'DELETE') && response.status === HTTP_STATUS_FORBIDDEN) {
      return new ForbiddenApiError(await response.text());
    }

    // Any other 5xx (500/502/504) is server-side and critical, regardless of method.
    const isServerFailure = response.status >= HTTP_STATUS_INTERNAL_SERVER_ERROR;
    const buildError = (message: string): HttpClientError =>
      isServerFailure
        ? new ServerError(response.status, message)
        : new UnexpectedApiError(response.status, message);

    if (method === 'GET') {
      if (response.status === HTTP_STATUS_FORBIDDEN || response.status === HTTP_STATUS_NOT_FOUND) {
        return new AccessDeniedError(response.status);
      }
      if (response.status === HTTP_STATUS_BAD_REQUEST) {
        return await parseBadRequestError(response, this.isCloud);
      }
      const errorText = await response.text();
      logger.debug(`SonarQube GET ${response.url} failed: ${response.status} ${errorText}`);
      return buildError(`SonarQube API error: ${response.status} ${response.statusText}`);
    }

    const errorText = await response.text();
    return buildError(
      `SonarQube API error: ${response.status} ${response.statusText} - ${errorText}`,
    );
  }

  /**
   * genericRequest is a generic method to make arbitrary HTTP requests.
   * It should ONLY be used for the `sonar api` command.
   */
  genericRequest(
    method: HttpMethod,
    endpoint: string,
    console: Console,
    data?: string,
    contentType: 'json' | 'form' = 'json',
    debug = false,
  ): ResultAsync<string, HttpClientError> {
    const headers = this.commonHeaders(contentType);
    let requestBody: string | undefined;

    if (data && METHODS_WITH_BODY.has(method)) {
      if (contentType === 'form') {
        const parsed = JSON.parse(data) as Record<string, string | number | boolean | null>;
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(parsed)) {
          params.set(key, String(value));
        }
        requestBody = params.toString();
      } else {
        requestBody = data;
      }
    }

    const timeout = method === 'GET' ? GET_REQUEST_TIMEOUT_MS : POST_REQUEST_TIMEOUT_MS;

    const normalizedEndpoint = normalizeCloudV2Endpoint(this.serverURL, endpoint);
    const url = `${this.apiHostFor(normalizedEndpoint)}${normalizedEndpoint}`;

    if (debug) {
      console.print(`request method: ${method}`, 'stderr');
      console.print(`request url: ${url}`, 'stderr');
      console.print(
        `request headers: ${JSON.stringify(redactSensitiveHeaders(headers))}`,
        'stderr',
      );
      console.print(`request body: ${requestBody}`, 'stderr');
    }

    return ResultAsync.fromPromise(
      fetchAuthenticated(url, buildRequest(method, headers, timeout, requestBody)),
      toError,
    ).andThen((response) => {
      if (debug) {
        console.print(`response status: ${response.status}`, 'stderr');
        console.print(`response headers: ${JSON.stringify(response.headers)}`, 'stderr');
      }
      return ResultAsync.fromPromise(response.text(), (error) => {
        const message = error instanceof Error ? error.message : String(error);
        return response.ok
          ? new UnexpectedApiError(response.status, message)
          : genericStatusError(response, message);
      }).andThen((body) =>
        response.ok ? okAsync(body) : errAsync(genericStatusError(response, body)),
      );
    });
  }

  /**
   * Make GET request to SonarQube API. A 204 or empty body resolves to `Ok(undefined)`; use
   * `get<void>` when the endpoint carries no JSON payload.
   */
  get<T>(
    endpoint: string,
    params?: QueryParams,
    timeoutMs?: number,
  ): ResultAsync<T, HttpClientError> {
    return this.getSafe<T>(endpoint, params, timeoutMs).andThen((result) =>
      this.toGetResult(result),
    );
  }

  /** Download authenticated binary content through the same network and redirect protections. */
  getBytes(
    endpoint: string,
    timeoutMs = GET_REQUEST_TIMEOUT_MS,
  ): ResultAsync<ArrayBuffer, HttpClientError> {
    return ResultAsync.fromPromise(
      fetchAuthenticated(
        `${this.apiHostFor(endpoint)}${endpoint}`,
        buildRequest(
          'GET',
          { ...this.commonHeaders(), Accept: 'application/octet-stream' },
          timeoutMs,
          undefined,
        ),
      ),
      toError,
    ).andThen((response) =>
      this.toStatusCheckedResult(response, 'GET', () => response.arrayBuffer()),
    );
  }

  /**
   * Like `get`, but treats a 404 as a meaningful, expected answer instead of a failure:
   * resolves to `Ok(null)` when the server responds 404. Every other non-2xx status
   * (403, 429, 503, network error, ...) still yields the normal typed error, exactly
   * as `get` would.
   */
  getOrNullIf404<T>(
    endpoint: string,
    params?: QueryParams,
    timeoutMs?: number,
  ): ResultAsync<T | null, HttpClientError> {
    return this.getSafe<T>(endpoint, params, timeoutMs).andThen((result) => {
      if (result.response.status === HTTP_STATUS_NOT_FOUND) {
        return okAsync(null);
      }
      return this.toGetResult(result);
    });
  }

  private toGetResult<T>(result: SafeGetResult<T>): ResultAsync<T, HttpClientError> {
    return ResultAsync.fromPromise(this.buildStatusError(result.response, 'GET'), toError).andThen(
      (error) => {
        if (error) {
          return errAsync(error);
        }
        return okAsync(result.value as T);
      },
    );
  }

  /**
   * Resolves to `{ response, value }` and never rejects. Only the *status* is left
   * uninterpreted (`value` is `undefined` on a non-2xx response) for the handful of
   * callers (`getOrNullIf404`, `ProjectBindingsClient`, `checkHubEntitlement`) that need to
   * branch on the status themselves instead of getting a single typed error for "not 2xx".
   * A transport failure (DNS/TLS, connection refused,
   * timeout) becomes `TransportError`; a body-parse failure on an otherwise-2xx response becomes
   * `UnexpectedApiError` instead, since the server did answer. Same split as
   * `genericRequest` and `toStatusCheckedResult`, so a malformed body classifies the same way regardless
   * of which method reads it.
   */
  getSafe<TValue>(
    endpoint: string,
    params?: QueryParams,
    timeoutMs: number = GET_REQUEST_TIMEOUT_MS,
  ): ResultAsync<SafeGetResult<TValue>, HttpClientError> {
    return ResultAsync.fromPromise(
      (async (): Promise<Response> => {
        const url = new URL(`${this.apiHostFor(endpoint)}${endpoint}`);
        if (params) {
          Object.entries(params).forEach(([key, value]) => {
            url.searchParams.append(key, String(value));
          });
        }
        const send = (attemptTimeoutMs: number) =>
          fetchAuthenticated(
            url.toString(),
            buildRequest('GET', this.commonHeaders(), attemptTimeoutMs, undefined),
          );
        return this.readRetryPolicy
          ? await sendWithRetry(send, timeoutMs, this.readRetryPolicy)
          : await send(timeoutMs);
      })(),
      toError,
    ).andThen((response) =>
      ResultAsync.fromPromise(
        response.ok ? readOkGetJsonBody<TValue>(response) : Promise.resolve(undefined),
        (err) =>
          new UnexpectedApiError(response.status, err instanceof Error ? err.message : String(err)),
      ).map((value) => ({ response, value })),
    );
  }

  /**
   * Make POST request to SonarQube API using Bearer token
   */
  post<T>(
    endpoint: string,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ): ResultAsync<T, HttpClientError> {
    const url = `${this.apiHostFor(endpoint)}${endpoint}`;
    const headers = { ...this.commonHeaders('json'), ...extraHeaders };

    return ResultAsync.fromPromise(
      fetchAuthenticated(
        url,
        buildRequest('POST', headers, POST_REQUEST_TIMEOUT_MS, JSON.stringify(body)),
      ),
      toError,
    ).andThen((response) =>
      this.toStatusCheckedResult(response, 'POST', () => response.json() as Promise<T>),
    );
  }

  /** Replace a JSON resource through the authenticated proxy/TLS-aware transport. */
  patch<T>(endpoint: string, body: unknown): ResultAsync<T, HttpClientError> {
    const url = `${this.apiHostFor(endpoint)}${endpoint}`;
    const headers = {
      ...this.commonHeaders('json'),
      'Content-Type': 'application/merge-patch+json',
    };
    return ResultAsync.fromPromise(
      fetchAuthenticated(
        url,
        buildRequest('PATCH', headers, POST_REQUEST_TIMEOUT_MS, JSON.stringify(body)),
      ),
      toError,
    ).andThen((response) =>
      this.toStatusCheckedResult(response, 'PATCH', () => response.json() as Promise<T>),
    );
  }

  /** Make DELETE request to SonarQube API; the response body is discarded. */
  delete(endpoint: string): ResultAsync<void, HttpClientError> {
    const url = `${this.apiHostFor(endpoint)}${endpoint}`;

    return ResultAsync.fromPromise(
      fetchAuthenticated(
        url,
        buildRequest('DELETE', this.commonHeaders(), POST_REQUEST_TIMEOUT_MS, undefined),
      ),
      toError,
    ).andThen((response) =>
      this.toStatusCheckedResult(response, 'DELETE', () => Promise.resolve(undefined)),
    );
  }

  /**
   * Generic helper to POST a form-encoded body to a SonarQube endpoint using the
   * configured Bearer token. Resolves to `Err` (never throws) on a non-2xx response or a
   * transport failure, so callers can handle failures (e.g. best-effort logout). The
   * response body is discarded.
   */
  postForm(
    endpoint: string,
    params: Record<string, string>,
    timeoutMs: number = POST_REQUEST_TIMEOUT_MS,
  ): ResultAsync<void, HttpClientError> {
    const url = `${this.apiHostFor(endpoint)}${endpoint}`;

    return ResultAsync.fromPromise(
      fetchAuthenticated(
        url,
        buildRequest(
          'POST',
          this.commonHeaders('form'),
          timeoutMs,
          new URLSearchParams(params).toString(),
        ),
      ),
      toError,
    ).andThen((response) =>
      this.toStatusCheckedResult(response, 'POST', () => Promise.resolve(undefined)),
    );
  }

  /**
   * Like `postForm`, but parses and returns the JSON response body instead of
   * discarding it. Used for legacy endpoints that are
   * form-encoded on the request side but return a JSON body.
   */
  postFormJson<T>(
    endpoint: string,
    params: Record<string, string>,
  ): ResultAsync<T, HttpClientError> {
    const url = `${this.apiHostFor(endpoint)}${endpoint}`;

    return ResultAsync.fromPromise(
      fetchAuthenticated(
        url,
        buildRequest(
          'POST',
          this.commonHeaders('form'),
          POST_REQUEST_TIMEOUT_MS,
          new URLSearchParams(params).toString(),
        ),
      ),
      toError,
    ).andThen((response) =>
      this.toStatusCheckedResult(response, 'POST', () => response.json() as Promise<T>),
    );
  }

  /**
   * Shared tail for every method built on a single request/response round trip: check
   * the response status, and only read the body when the status was OK. `readBody` must
   * itself never reject on a well-formed response. A rejection there (e.g. malformed
   * JSON) is reported as `UnexpectedApiError` rather than `TransportError`, since the
   * server did answer.
   */
  private toStatusCheckedResult<T>(
    response: Response,
    method: HttpMethod,
    readBody: () => Promise<T>,
  ): ResultAsync<T, HttpClientError> {
    return ResultAsync.fromPromise(this.buildStatusError(response, method), toError).andThen(
      (error) => {
        if (error) {
          return errAsync(error);
        }
        return ResultAsync.fromPromise(
          readBody(),
          (err) =>
            new UnexpectedApiError(
              response.status,
              err instanceof Error ? err.message : String(err),
            ),
        );
      },
    );
  }
}

async function readOkGetJsonBody<T>(response: Response): Promise<T | undefined> {
  if (response.status === HTTP_STATUS_NO_CONTENT) {
    return undefined;
  }
  const text = await response.text();
  if (text.trim().length === 0) {
    return undefined;
  }
  return JSON.parse(text) as T;
}

/**
 * Wraps whatever escaped the request itself as a `TransportError`: a throw from
 * `fetchAuthenticated` (DNS/TLS/proxy failure, connection refused, timeout, abort), before
 * any response was received. A body-parse failure on a response that did arrive is a
 * separate case: `genericRequest` preserves non-2xx status classes, while successful
 * responses with unreadable bodies become `UnexpectedApiError`; see also `getSafe`
 * and `toStatusCheckedResult`.
 *
 * `NetworkConfigError` is passed through unwrapped: it already describes the failure
 * precisely and is matched by name elsewhere (e.g. `remediationHintFor`), so re-wrapping
 * it would drop its remediation hint. It stays classified as critical in
 * `isCriticalFailure` regardless.
 */
function toError(err: unknown): HttpClientError {
  if (err instanceof NetworkConfigError) {
    return err;
  }
  if (err instanceof Error) {
    return new TransportError(err.message, { cause: err });
  }
  return new TransportError(typeof err === 'string' ? err : 'Request failed', { cause: err });
}

function redactSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  if (headers.Authorization) {
    return { ...headers, Authorization: 'REDACTED' };
  }
  return headers;
}

interface StructuredErrorBody {
  message?: string;
  errors?: unknown;
  code?: string;
  meta?: RequestPayloadTooLargeMeta | Record<string, unknown>;
}

async function readStructuredErrorBody(response: Response): Promise<{
  body?: StructuredErrorBody;
  text: string;
}> {
  const text = await response.text();
  try {
    return { body: JSON.parse(text) as StructuredErrorBody, text };
  } catch {
    return { text };
  }
}

function genericStatusError(response: Response, body: string): HttpClientError {
  const message = apiErrorFallbackMessage(response, body);
  if (response.status === HTTP_STATUS_TOO_MANY_REQUESTS) {
    return new RateLimitError(message, parseRetryAfterMs(response.headers));
  }
  if (response.status === HTTP_STATUS_SERVICE_UNAVAILABLE) {
    return new ServiceUnavailableError(message, parseRetryAfterMs(response.headers));
  }
  return response.status >= HTTP_STATUS_INTERNAL_SERVER_ERROR
    ? new ServerError(response.status, message)
    : new UnexpectedApiError(response.status, message);
}

function apiErrorFallbackMessage(response: Response, text: string, emptyBodyHint?: string): string {
  const detail = text || emptyBodyHint;
  const suffix = detail ? ` - ${detail}` : '';
  return `SonarQube API error: ${response.status} ${response.statusText}${suffix}`;
}

async function parseBadRequestError(
  response: Response,
  isCloud: boolean,
): Promise<BadRequestError> {
  const { body, text } = await readStructuredErrorBody(response);
  const emptyBodyHint = isCloud
    ? 'Check the request parameters and organization.'
    : 'Check the request parameters.';
  const fallback = apiErrorFallbackMessage(response, text, emptyBodyHint);
  if (!body) {
    return new BadRequestError(fallback);
  }
  const message = typeof body.message === 'string' && body.message ? body.message : undefined;
  const entries = Array.isArray(body.errors)
    ? (body.errors as Array<{ msg?: unknown } | null>)
    : [];
  const messages = entries.flatMap((entry) =>
    typeof entry?.msg === 'string' && entry.msg ? [entry.msg] : [],
  );
  return new BadRequestError(
    message ?? messages.at(0) ?? fallback,
    body.code,
    body.meta as Record<string, unknown> | undefined,
    messages,
  );
}

async function parseRequestPayloadTooLargeError(
  response: Response,
): Promise<RequestPayloadTooLargeError> {
  const { body, text } = await readStructuredErrorBody(response);
  const fallback = apiErrorFallbackMessage(response, text);
  if (!body) {
    return new RequestPayloadTooLargeError(fallback);
  }
  const message = body.message ?? fallback;
  const code =
    body.code === 'REQUEST_TOO_LARGE' || body.code === 'TOO_MANY_FILES' ? body.code : undefined;
  const meta = body.meta;
  return new RequestPayloadTooLargeError(message, code, meta);
}
