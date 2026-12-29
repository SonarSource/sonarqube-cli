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
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ErrorEvent, EventHint } from '@sentry/bun';
import * as Sentry from '@sentry/bun';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { CommandFailedError, InvalidOptionError } from '@/core/commands/command-error.ts';
import { ENV_DO_NOT_TRACK, ENV_SONAR_USER_HOME } from '@/core/config-constants.ts';
import { NetworkConfigError } from '@/core/errors.ts';
import { GitHubClient } from '@/core/github/client.ts';
import {
  ENABLED_INTEGRATIONS,
  flushSentry,
  initSentry,
  reportUnexpectedError,
} from '@/core/observability/sentry.ts';
import { TransportError } from '@/core/server/errors.ts';
import * as fetchModule from '@/core/server/fetch.ts';
import { SonarHttpClient } from '@/core/server/http-client.ts';
import { ENV_TELEMETRY_EGRESS } from '@/core/telemetry/egress.ts';
import * as userModule from '@/core/telemetry/user.ts';

import { restoreEnv } from '../../../_common/isolated-cli-env.ts';
import { disableTelemetryInConfigFile } from '../../../_common/telemetry-helpers.ts';

function makeErrorEvent(filenames: (string | undefined)[][]): ErrorEvent {
  return {
    exception: {
      values: filenames.map((frames) => ({
        stacktrace: {
          frames: frames.map((filename) => ({ filename })),
        },
      })),
    },
    type: undefined,
  };
}

function makeEventWithBreadcrumbs(messages: (string | undefined)[]): ErrorEvent {
  return {
    type: undefined,
    breadcrumbs: messages.map((message) => ({ message })),
  };
}

function captureBeforeSend(): (event: ErrorEvent, hint: EventHint) => ErrorEvent {
  const initCall = initSpy.mock.calls[0];
  const options = initCall[0] as Sentry.BunOptions;
  return options.beforeSend as (event: ErrorEvent, hint: EventHint) => ErrorEvent;
}

let initSpy: ReturnType<typeof spyOn>;
let setUserSpy: ReturnType<typeof spyOn>;
let getUserIdSpy: ReturnType<typeof spyOn>;
let flushSpy: ReturnType<typeof spyOn>;
let getClientSpy: ReturnType<typeof spyOn>;
let fetchAuthenticatedSpy: ReturnType<typeof spyOn>;
let savedEgress: string | undefined;
let savedSonarUserHome: string | undefined;
let testDir: string;
let savedCliVersion: string | undefined;

beforeEach(() => {
  savedSonarUserHome = process.env[ENV_SONAR_USER_HOME];
  testDir = mkdtempSync(join(tmpdir(), 'sentry-test-'));
  process.env[ENV_SONAR_USER_HOME] = testDir;
  // Cleared so the init path runs; Sentry.init is mocked below.
  savedEgress = process.env[ENV_TELEMETRY_EGRESS];
  savedCliVersion = process.env.SONARQUBE_CLI_VERSION;
  delete process.env[ENV_TELEMETRY_EGRESS];

  initSpy = spyOn(Sentry, 'init').mockImplementation(() => undefined);
  setUserSpy = spyOn(Sentry, 'setUser').mockImplementation(() => {});
  getUserIdSpy = spyOn(userModule, 'getOrCreateUserId').mockReturnValue('test-machine-id');
  flushSpy = spyOn(Sentry, 'flush').mockResolvedValue(true);
  getClientSpy = spyOn(Sentry, 'getClient').mockReturnValue(undefined);
  fetchAuthenticatedSpy = spyOn(fetchModule, 'fetchAuthenticated').mockResolvedValue(
    new Response(undefined, {
      headers: {
        'Retry-After': '60',
        'X-Sentry-Rate-Limits': 'error:60:organization',
      },
      status: 200,
    }),
  );
  delete process.env[ENV_DO_NOT_TRACK];
});

afterEach(() => {
  initSpy.mockRestore();
  setUserSpy.mockRestore();
  getUserIdSpy.mockRestore();
  flushSpy.mockRestore();
  getClientSpy.mockRestore();
  fetchAuthenticatedSpy.mockRestore();
  delete process.env['SONARSOURCE_DOGFOODING'];
  process.env[ENV_DO_NOT_TRACK] = '1';
  restoreEnv(ENV_TELEMETRY_EGRESS, savedEgress);
  restoreEnv(ENV_SONAR_USER_HOME, savedSonarUserHome);
  rmSync(testDir, { recursive: true, force: true });
  restoreEnv('SONARQUBE_CLI_VERSION', savedCliVersion);
});

describe('initSentry', () => {
  describe('when telemetry is disabled', () => {
    it('does not call Sentry.init', () => {
      disableTelemetryInConfigFile();

      initSentry();

      expect(initSpy).not.toHaveBeenCalled();
    });

    it('does not call Sentry.setUser', () => {
      disableTelemetryInConfigFile();

      initSentry();

      expect(setUserSpy).not.toHaveBeenCalled();
    });

    it('does not call Sentry.init when DO_NOT_TRACK is set', () => {
      process.env[ENV_DO_NOT_TRACK] = '1';

      initSentry();

      expect(initSpy).not.toHaveBeenCalled();
    });
  });

  describe('when telemetry is enabled', () => {
    it('sets the release to the compiled CLI version', () => {
      process.env.SONARQUBE_CLI_VERSION = '1.10.0.12345';

      initSentry();

      const options = initSpy.mock.calls[0][0] as Sentry.BunOptions;
      expect(options.release).toBe('1.10.0.12345');
    });

    it('only enables allowlisted integrations', () => {
      initSentry();

      const options = initSpy.mock.calls[0][0] as Sentry.BunOptions;
      type Integrations = NonNullable<Sentry.BunOptions['integrations']>;
      const integrations = options.integrations as Extract<
        Integrations,
        (...args: never[]) => unknown
      >;
      const defaults = Sentry.getDefaultIntegrations({});
      const names = integrations(defaults).map(({ name }) => name);

      expect(names).not.toContain('Express');
      expect(names).not.toContain('Hono');
      expect(names).not.toContain('Console');
      expect(names.every((name) => ENABLED_INTEGRATIONS.has(name))).toBe(true);
      // Guards against a typo in the allowlist silently dropping an integration.
      expect(names).toContain('OnUncaughtException');
      expect(names).toContain('ProcessSession');
    });

    it('calls Sentry.init', () => {
      initSentry();

      expect(initSpy).toHaveBeenCalledTimes(1);
    });

    it('preserves the restrictive data collection settings', () => {
      initSentry();

      const options = initSpy.mock.calls[0][0] as Sentry.BunOptions;
      expect(options.dataCollection).toEqual({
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
      });
    });

    it('sets environment to "production" when SONARSOURCE_DOGFOODING is not set', () => {
      delete process.env['SONARSOURCE_DOGFOODING'];

      initSentry();

      const options = initSpy.mock.calls[0][0] as Sentry.BunOptions;
      expect(options.environment).toBe('production');
    });

    it('sets environment to "dogfood" when SONARSOURCE_DOGFOODING=1', () => {
      process.env['SONARSOURCE_DOGFOODING'] = '1';

      initSentry();

      const options = initSpy.mock.calls[0][0] as Sentry.BunOptions;
      expect(options.environment).toBe('dogfood');
    });

    it('sets environment to "production" when SONARSOURCE_DOGFOODING is not "1"', () => {
      process.env['SONARSOURCE_DOGFOODING'] = '0';

      initSentry();

      const options = initSpy.mock.calls[0][0] as Sentry.BunOptions;
      expect(options.environment).toBe('production');
    });

    it('sets the user ID from getOrCreateUserId', () => {
      getUserIdSpy.mockReturnValue('my-machine-id');

      initSentry();

      expect(setUserSpy).toHaveBeenCalledWith({ id: 'my-machine-id' });
    });

    it('sends envelopes through the authenticated fetch wrapper', async () => {
      initSentry();

      const options = initSpy.mock.calls[0][0] as Sentry.BunOptions;
      if (!options.transport) {
        throw new Error('Expected Sentry transport to be configured');
      }
      const transport = options.transport({
        headers: { 'X-Sentry-Auth': 'Sentry sentry_key=key' },
        recordDroppedEvent: () => {},
        url: 'https://sentry.example/api/123/envelope/',
      });

      const result = await transport.send([
        { event_id: 'a'.repeat(32), sent_at: '2026-09-22T12:00:00.000Z' },
        [[{ type: 'event' }, { message: 'test event' }]],
      ] as never);

      expect(fetchAuthenticatedSpy).toHaveBeenCalledWith(
        'https://sentry.example/api/123/envelope/',
        expect.objectContaining({
          headers: { 'X-Sentry-Auth': 'Sentry sentry_key=key' },
          method: 'POST',
          // Without a signal a stalled endpoint outlives the command, because the flush
          // timeout stops us waiting without cancelling the upload.
          signal: expect.any(AbortSignal),
        }),
      );
      expect(result).toEqual({
        headers: {
          'retry-after': '60',
          'x-sentry-rate-limits': 'error:60:organization',
        },
        statusCode: 200,
      });
    });
  });
});

describe('reportUnexpectedError', () => {
  let captureSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    captureSpy = spyOn(Sentry, 'captureException').mockReturnValue('event-id');
  });

  afterEach(() => {
    captureSpy.mockRestore();
  });

  it.each([
    new TypeError('bug'),
    new Error('should never happen'),
    new SyntaxError('Unexpected token'),
    Object.assign(new Error('no such file'), { code: 'ENOENT' }),
  ])('reports %p', (error) => {
    reportUnexpectedError(error);

    expect(captureSpy).toHaveBeenCalledWith(error);
  });

  it.each([
    new CommandFailedError('expected'),
    new InvalidOptionError('expected'),
    new TransportError('connection refused'),
    new NetworkConfigError('bad proxy'),
  ])('does not report %p', (error) => {
    reportUnexpectedError(error);

    expect(captureSpy).not.toHaveBeenCalled();
  });
});

describe('flushSentry', () => {
  it('flushes when a Sentry client is initialized', async () => {
    getClientSpy.mockReturnValue({});

    await flushSentry();

    expect(flushSpy).toHaveBeenCalledTimes(1);
  });

  it('does not flush when no Sentry client was initialized', async () => {
    getClientSpy.mockReturnValue(undefined);

    await flushSentry();

    expect(flushSpy).not.toHaveBeenCalled();
  });
});

describe('scrubPii', () => {
  it('removes the host name', () => {
    initSentry();

    const result = captureBeforeSend()({ type: undefined, server_name: 'my-laptop' }, {});

    expect(result.server_name).toBeUndefined();
  });

  describe('requested URLs', () => {
    function scrubRequest(url: string) {
      initSentry();
      const data = { method: 'GET', status_code: 200, url, 'url.query': 'projects=secret' };
      return captureBeforeSend()({ type: undefined, breadcrumbs: [{ data }] }, {}).breadcrumbs![0]
        .data;
    }

    const requestedUrl = () => fetchAuthenticatedSpy.mock.calls[0][0] as string;

    it.each([
      ['https://sonar.example:9000', '/api/issues/search'],
      ['https://intranet.example/team-x/', '/api/issues/search'],
      ['https://sonarcloud.io', '/api/issues/search'],
      ['https://sonarcloud.io', '/sca/feature-enabled'],
    ])('keeps only the endpoint of a request to %s%s', async (serverUrl, endpoint) => {
      await new SonarHttpClient(serverUrl, 'token').get(endpoint, { projects: 'secret' });

      expect(scrubRequest(`${requestedUrl()}#top`)).toEqual({
        method: 'GET',
        status_code: 200,
        url: endpoint,
      });
    });

    it('drops the URL of a GitHub request', async () => {
      await new GitHubClient('token')
        .getFileContent('my-company/private-repo', 'internal-file', 'main')
        .catch(() => undefined);
      expect(requestedUrl()).toContain('/repos/my-company/private-repo/contents/internal-file');

      expect(scrubRequest(requestedUrl())).toEqual({ method: 'GET', status_code: 200 });
    });

    it.each([
      'not a url',
      'https://intranet.example/team-x-private/api/issues/search',
      'https://intranet.example/other/api/issues/search',
    ])('drops %s, which is not below a SonarQube base URL', async (url) => {
      await new SonarHttpClient('https://intranet.example/team-x', 'token').get(
        '/api/issues/search',
      );

      expect(scrubRequest(url)).toEqual({ method: 'GET', status_code: 200 });
    });
  });

  it('replaces the home directory with ~ in a frame filename', () => {
    initSentry();
    const beforeSend = captureBeforeSend();

    const event = makeErrorEvent([[`${homedir()}/project/src/index.ts`]]);
    const result = beforeSend(event, {});

    expect(result.exception!.values![0].stacktrace!.frames![0].filename).toBe(
      '~/project/src/index.ts',
    );
  });

  it('replaces multiple occurrences of the home directory in the same filename', () => {
    initSentry();
    const beforeSend = captureBeforeSend();

    const home = homedir();
    const event = makeErrorEvent([[`${home}/a/${home}/b.ts`]]);
    const result = beforeSend(event, {});

    expect(result.exception!.values![0].stacktrace!.frames![0].filename).toBe('~/a/~/b.ts');
  });

  it('scrubs all frames across multiple exceptions', () => {
    initSentry();
    const beforeSend = captureBeforeSend();

    const home = homedir();
    const event = makeErrorEvent([[`${home}/src/a.ts`, `${home}/src/b.ts`], [`${home}/src/c.ts`]]);
    const result = beforeSend(event, {});

    expect(result.exception!.values![0].stacktrace!.frames![0].filename).toBe('~/src/a.ts');
    expect(result.exception!.values![0].stacktrace!.frames![1].filename).toBe('~/src/b.ts');
    expect(result.exception!.values![1].stacktrace!.frames![0].filename).toBe('~/src/c.ts');
  });

  it('leaves filenames that do not contain the home directory unchanged', () => {
    initSentry();
    const beforeSend = captureBeforeSend();

    const event = makeErrorEvent([['/usr/local/lib/node_modules/foo/index.js']]);
    const result = beforeSend(event, {});

    expect(result.exception!.values![0].stacktrace!.frames![0].filename).toBe(
      '/usr/local/lib/node_modules/foo/index.js',
    );
  });

  it('handles frames with no filename without throwing', () => {
    initSentry();
    const beforeSend = captureBeforeSend();

    const event = makeErrorEvent([[undefined]]);

    expect(() => beforeSend(event, {})).not.toThrow();
  });

  it('handles events with no exceptions without throwing', () => {
    initSentry();
    const beforeSend = captureBeforeSend();

    expect(() => beforeSend({ type: undefined }, {})).not.toThrow();
  });

  describe('generic recursive scrubbing', () => {
    it('scrubs strings in arbitrary nested objects not part of the known event structure', () => {
      initSentry();
      const beforeSend = captureBeforeSend();

      const home = homedir();
      const event: ErrorEvent = {
        type: undefined,
        contexts: { app: { cwd: `${home}/project`, note: 'no path here' } },
      };
      const result = beforeSend(event, {});

      expect(result.contexts!.app).toEqual({ cwd: '~/project', note: 'no path here' });
    });

    it('scrubs strings inside arrays', () => {
      initSentry();
      const beforeSend = captureBeforeSend();

      const home = homedir();
      const event: ErrorEvent = {
        type: undefined,
        contexts: { app: { paths: [`${home}/a`, `${home}/b`, 'unrelated'] } },
      };
      const result = beforeSend(event, {});

      expect(result.contexts!.app).toEqual({ paths: ['~/a', '~/b', 'unrelated'] });
    });

    it('scrubs a realistic production event across all string fields', () => {
      initSentry();
      const beforeSend = captureBeforeSend();

      const home = homedir();
      const event: ErrorEvent = {
        type: undefined,
        exception: {
          values: [
            {
              stacktrace: {
                frames: [{ filename: `${home}/project/src/core/state/state-manager.ts` }],
              },
            },
          ],
        },
        breadcrumbs: [{ message: `loading config from ${home}/.sonar` }],
        contexts: { app: { configPath: `${home}/.sonar/state.json` } },
      };
      const result = beforeSend(event, {});

      expect(result.exception!.values![0].stacktrace!.frames![0].filename).toBe(
        '~/project/src/core/state/state-manager.ts',
      );
      expect(result.breadcrumbs![0].message).toBe('loading config from ~/.sonar');
      expect(result.contexts!.app).toEqual({ configPath: '~/.sonar/state.json' });
    });
  });

  describe('error details', () => {
    function scrubError(originalException: Error, event: Partial<ErrorEvent> = {}) {
      initSentry();
      const { name: type, message: value } = originalException;
      return captureBeforeSend()(
        { type: undefined, exception: { values: [{ type, value }] }, ...event },
        { originalException },
      );
    }

    it.each([
      new Error('project key "secret" is invalid'),
      new TypeError("Invalid header name: 'secret name'"),
      new SyntaxError('Unexpected identifier "secret"'),
      Object.assign(new TypeError('"secret" cannot be parsed as a URL'), {
        code: 'ERR_INVALID_URL',
      }),
    ])('drops the message of %p', (error) => {
      expect(scrubError(error).exception!.values).toEqual([{ type: error.name }]);
    });

    it('drops the message of a cause but keeps its code', () => {
      const cause = Object.assign(new Error('secret'), { code: 'EACCES' });
      const values = [
        { type: 'Error', value: 'secret' },
        { type: 'TypeError', value: 'bug' },
      ];

      const result = scrubError(new TypeError('bug', { cause }), { exception: { values } });

      expect(result.exception!.values).toEqual([{ type: 'Error' }, { type: 'TypeError' }]);
      expect(result.tags).toEqual({ error_code: 'EACCES' });
    });

    it('stops at a circular cause', () => {
      const error = new TypeError('bug');
      error.cause = error;

      expect(scrubError(error).exception!.values).toEqual([{ type: 'TypeError' }]);
    });

    it('drops a thrown object that is not an error', () => {
      initSentry();
      const originalException = { token: 'secret' };

      const result = captureBeforeSend()(
        { type: undefined, extra: { __serialized__: originalException } },
        { originalException },
      );

      expect(JSON.stringify(result)).not.toContain('secret');
    });

    it('drops the command line of a failed process', () => {
      const error = Object.assign(new Error('spawn failed'), { code: 'ENOENT' });
      const contexts = { node_system_error: { code: 'ENOENT', spawnargs: ['--token', 'secret'] } };

      const result = scrubError(error, { contexts });

      expect(JSON.stringify(result)).not.toContain('secret');
      expect(result.tags).toEqual({ error_code: 'ENOENT' });
    });
  });

  describe('breadcrumb scrubbing', () => {
    it('replaces the home directory with ~ in breadcrumb messages', () => {
      initSentry();
      const beforeSend = captureBeforeSend();

      const event = makeEventWithBreadcrumbs([`read file ${homedir()}/config.json`]);
      const result = beforeSend(event, {});

      expect(result.breadcrumbs![0].message).toBe('read file ~/config.json');
    });

    it('scrubs all breadcrumbs in the event', () => {
      initSentry();
      const beforeSend = captureBeforeSend();

      const home = homedir();
      const event = makeEventWithBreadcrumbs([`${home}/a`, `${home}/b`]);
      const result = beforeSend(event, {});

      expect(result.breadcrumbs![0].message).toBe('~/a');
      expect(result.breadcrumbs![1].message).toBe('~/b');
    });

    it('handles breadcrumbs with no message without throwing', () => {
      initSentry();
      const beforeSend = captureBeforeSend();

      const event = makeEventWithBreadcrumbs([undefined]);

      expect(() => beforeSend(event, {})).not.toThrow();
    });

    it('handles events with no breadcrumbs without throwing', () => {
      initSentry();
      const beforeSend = captureBeforeSend();

      expect(() => beforeSend({ type: undefined }, {})).not.toThrow();
    });
  });
});
