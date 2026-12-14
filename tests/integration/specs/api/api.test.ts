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

// Integration tests for `api` — generic authenticated API requests

import { STATUS_CODES } from 'node:http';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';

describe('api', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'exits with code 1 when not authenticated',
    async () => {
      const result = await harness.run('api get /api/system/status');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('Not authenticated');
    },
    { timeout: 15000 },
  );

  it.each([
    ['for an invalid HTTP method', 'api trace /api/system/status', "Invalid HTTP method 'trace'"],
    [
      'when endpoint does not start with /',
      'api get api/system/status',
      "Endpoint must start with '/'",
    ],
    [
      'when --data is not valid JSON',
      'api post /api/system/status --data not-json',
      '--data must be valid JSON',
    ],
  ])(
    'exits with code 2 %s',
    async (_, command, expectedError) => {
      harness.withAuth('http://localhost:19999', 'fake-token');

      const result = await harness.run(command);

      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).toContain(expectedError);
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 2 when --data is used with GET',
    async () => {
      harness.withAuth('http://localhost:19999', 'fake-token');

      const result = await harness.run(`api get /api/system/status --data '{"k":"v"}'`);

      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).toContain('--data is only valid for');
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 2 when --data is used with DELETE',
    async () => {
      harness.withAuth('http://localhost:19999', 'fake-token');

      const result = await harness.run(`api delete /api/system/status --data '{"k":"v"}'`);

      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).toContain('--data is only valid for');
    },
    { timeout: 15000 },
  );

  it(
    'returns response body from a successful GET request',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('valid-token').start();
      harness.withAuth(server.baseUrl(), 'valid-token');

      const result = await harness.run('api get /api/system/status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('"status"');
      expect(result.stdout).toContain('UP');
    },
    { timeout: 15000 },
  );

  it(
    'sends the correct HTTP method to the server',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('valid-token').start();
      harness.withAuth(server.baseUrl(), 'valid-token');

      await harness.run('api delete /api/authentication/validate');

      const requests = server.getRecordedRequests();
      const req = requests.find((r) => r.path === '/api/authentication/validate');
      expect(req?.method).toBe('DELETE');
    },
    { timeout: 15000 },
  );

  it(
    'accepts lowercase method names',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('valid-token').start();
      harness.withAuth(server.baseUrl(), 'valid-token');

      const result = await harness.run('api get /api/system/status');

      expect(result.exitCode).toBe(0);
      const requests = server.getRecordedRequests();
      const req = requests.find((r) => r.path === '/api/system/status');
      expect(req?.method).toBe('GET');
    },
    { timeout: 15000 },
  );

  it(
    'sends POST request with --data body',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('valid-token').start();
      harness.withAuth(server.baseUrl(), 'valid-token');

      const result = await harness.run(
        `api post /api/authentication/validate --data '{"key":"value"}'`,
      );

      expect(result.exitCode).toBe(0);
      const requests = server.getRecordedRequests();
      const req = requests.find((r) => r.path === '/api/authentication/validate');
      expect(req?.method).toBe('POST');
    },
    { timeout: 15000 },
  );

  it(
    'a /api/v2-prefixed endpoint is rewritten and routed to the SonarCloud API host',
    async () => {
      const mainServer = await harness.newFakeServer().withAuthToken('cloud-token').start();
      const apiServer = await harness.newFakeServer().withAuthToken('cloud-token').start();
      const mainServerUrl = mainServer.baseUrl();
      harness.withAuth(mainServerUrl, 'cloud-token', 'my-org');

      await harness.run('api get "/api/v2/sca/issues-releases?projectKey=my-project"', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: mainServerUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: apiServer.baseUrl(),
        },
      });

      expect(apiServer.getRecordedRequests().some((r) => r.path === '/sca/issues-releases')).toBe(
        true,
      );
      expect(mainServer.getRecordedRequests()).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'a /api/v2-prefixed endpoint is left unchanged on SonarQube Server',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('valid-token').start();
      harness.withAuth(server.baseUrl(), 'valid-token');

      await harness.run('api get "/api/v2/sca/issues-releases?projectKey=my-project"');

      expect(
        server.getRecordedRequests().some((r) => r.path === '/api/v2/sca/issues-releases'),
      ).toBe(true);
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 1 when server returns 401 for invalid token',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('correct-token').start();
      harness.withAuth(server.baseUrl(), 'wrong-token');

      const result = await harness.run(`api post /api/authentication/validate --data '{"k":"v"}'`);

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('401');
    },
    { timeout: 15000 },
  );
  it.each([
    ['get', 400, '{"errors":[{"msg":"A component key is required"}]}'],
    ['get', 403, '{"errors":[{"msg":"Insufficient privileges"}]}'],
    ['get', 404, 'Project not found'],
    ['get', 429, '{"message":"Too many requests"}'],
    ['post', 400, '{"message":"Invalid parameters","code":"BAD_REQUEST"}'],
    ['post', 403, 'Forbidden request'],
    ['post', 413, '{"message":"Payload too large"}'],
    ['put', 500, 'Internal server error'],
    ['patch', 503, '<html>Service unavailable</html>'],
    ['delete', 502, 'Upstream failed\nTry again later'],
    ['get', 400, ''],
  ])(
    'reports the raw body for %s with HTTP %i',
    async (method, status, body) => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('valid-token')
        .withProjectsSearchError(status, body)
        .start();
      harness.withAuth(server.baseUrl(), 'valid-token');

      const result = await harness.run(`api ${method} /api/projects/search`);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe('');
      const statusText = STATUS_CODES[status];
      const expected = `SonarQube API error: ${status} ${statusText}${body ? ` - ${body}` : ''}`;
      expect(result.stderr).toContain(expected);
      if (!body) expect(result.stderr).not.toContain(' - ');
      if (status === 429) {
        expect(result.stderr).toContain('Wait a moment and try again.');
      }
      if (status === 503) {
        expect(result.stderr).toContain('Check your network connection and try again later.');
      }
    },
    { timeout: 15000 },
  );

  it('documents response output and the HTTP error format in help', async () => {
    const result = await harness.run('api --help');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Successful requests print the response body to stdout.');
    expect(result.stdout).toContain(
      'SonarQube API error: <status> <status text> - <response body>',
    );
    expect(result.stdout).toContain('without JSON parsing');
  });

  it('lists the V1 endpoints example in help', async () => {
    const result = await harness.run('api --help');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('sonar api get "/api/webservices/list"');
    expect(result.stdout).toContain(
      'V1 endpoints can be listed with "sonar api get /api/webservices/list" on both SonarQube Cloud and Server.',
    );
  });
});
