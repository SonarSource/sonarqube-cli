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

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';
import { initGitRepo, stageFile } from '../hook/git-test-helpers';

const TOKEN = 'valid-token';

describe.each([
  ['list projects', '/api/components/search'],
  ['list issues --project my-project --branch main', '/api/issues/search'],
  ['api get /api/components/search', '/api/components/search'],
])('retries of `%s`', (command, path) => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  async function startServer(
    failures: Array<{ status: number; headers?: Record<string, string> }>,
  ) {
    const server = await harness
      .newFakeServer()
      .withAuthToken(TOKEN)
      .withProject('my-project')
      .withFailuresBeforeSuccess(path, failures)
      .start();
    harness.withAuth(server.baseUrl(), TOKEN);
    return () => server.getRecordedRequests().filter((request) => request.path === path).length;
  }

  it.each([429, 500, 503])('recovers from one HTTP %d and says so on stderr', async (status) => {
    const requestCount = await startServer([{ status }]);

    const result = await harness.run(command);

    expect(result.exitCode).toBe(0);
    expect(() => JSON.parse(result.stdout) as unknown).not.toThrow();
    expect(result.stderr).toContain(`SonarQube request failed with HTTP ${status}. Retrying in`);
    expect(requestCount()).toBe(2);
  });

  it('stops after three attempts', async () => {
    const requestCount = await startServer([{ status: 503 }, { status: 503 }, { status: 503 }]);

    const result = await harness.run(command);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/❌ .*503/);
    expect(requestCount()).toBe(3);
  });

  it('fails right away when Retry-After is too long', async () => {
    const requestCount = await startServer([{ status: 429, headers: { 'Retry-After': '60' } }]);

    const result = await harness.run(command);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/❌ .*429/);
    expect(requestCount()).toBe(1);
  });
});

describe('retries by caller', () => {
  const SCA_PATH = '/api/v2/sca/feature-enabled';
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  async function startServer(path: string) {
    const server = await harness
      .newFakeServer()
      .withAuthToken(TOKEN)
      .withProject('my-project')
      .withVersion('2026.4.0.12345')
      .withScaEnabled(true)
      .withFailuresBeforeSuccess(path, [{ status: 503 }])
      .start();
    harness.withAuth(server.baseUrl(), TOKEN);
    return () => server.getRecordedRequests().filter((request) => request.path === path).length;
  }

  it('the git pre-commit hook retries', async () => {
    const requestCount = await startServer(SCA_PATH);
    initGitRepo(harness.cwd.path);
    stageFile(harness.cwd.path, 'package.json', '{"name":"demo","version":"1.0.0"}');
    harness.state().withSecretsBinaryInstalled().withScaScannerBinaryInstalled();

    const result = await harness.run('hook git-pre-commit -p my-project --dependency-risks');

    expect(result.stderr).toContain('SonarQube request failed with HTTP 503. Retrying in');
    expect(requestCount()).toBe(2);
  }, 30_000);

  it('an agent hook retries', async () => {
    const requestCount = await startServer(SCA_PATH);
    harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=my-project');

    await harness.runWithStdin(
      'hook agent-session-start --agent claude',
      JSON.stringify({ cwd: harness.cwd.path, hook_event_name: 'SessionStart' }),
    );

    expect(requestCount()).toBe(2);
  });

  it.each(['post', 'put', 'patch', 'delete'])(
    '`sonar api %s` sends one request',
    async (method) => {
      const path = '/api/components/search';
      const requestCount = await startServer(path);

      const result = await harness.run(`api ${method} ${path}`);

      expect(result.exitCode).toBe(1);
      expect(requestCount()).toBe(1);
    },
  );
});
