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

// Runs the production Sentry setup of the compiled binary against a fake server.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';
import type { FakeObservabilityServer } from '../../harness/fake-observability-server.ts';

describe('Sentry reporting', () => {
  let harness: TestHarness;
  let backend: FakeObservabilityServer;

  beforeEach(async () => {
    harness = await TestHarness.create();
    backend = harness.newFakeObservabilityServer();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it('reports a bug in a command without printing anything about Sentry', async () => {
    const result = await harness.run('crash command');

    expect(result.exitCode).toBe(1);
    expect(result.stderr.trim()).toBe('❌ deliberate crash');
    expect(backend.sentryEvents).toHaveLength(1);
    const exception = backend.sentryEvents[0].exception?.values?.[0];
    expect(exception?.type).toBe('TypeError');
    expect(exception?.value).toBeUndefined();
    expect(exception?.stacktrace?.frames).not.toBeEmpty();
  });

  it('reports a file system error without the path', async () => {
    const result = await harness.run('crash file');

    expect(result.stderr).toContain('missing-file');
    expect(backend.sentryEvents).toHaveLength(1);
    const [event] = backend.sentryEvents;
    expect(event.tags?.error_code).toBe('ENOENT');
    expect(event.exception?.values?.[0].stacktrace?.frames).not.toBeEmpty();
    expect(JSON.stringify(event)).not.toContain('missing-file');
  });

  it.each([
    ['timer', 'fatal'],
    ['rejection', 'error'],
  ])('reports an exception that escapes the command from a %s', async (kind, level) => {
    const result = await harness.run(`crash ${kind}`);

    expect(result.stderr).toContain('deliberate crash');
    expect(result.stderr).not.toMatch(/sentry/i);
    expect(backend.sentryEvents).toHaveLength(1);
    expect(backend.sentryEvents[0].level).toBe(level as 'fatal' | 'error');
    expect(backend.sentryEvents[0].release).toMatch(/^\d+\.\d+\.\d+/);
    const exception = backend.sentryEvents[0].exception?.values?.[0];
    expect(exception?.type).toBe('TypeError');
    expect(exception?.value).toBeUndefined();
    expect(exception?.stacktrace?.frames).not.toBeEmpty();
  });

  it('keeps the host name, server address and query out of the report', async () => {
    const server = await harness.newFakeServer().withAuthToken('token').start();
    harness.withAuth(server.baseUrl(), 'token');

    await harness.run('crash rejection');

    expect(backend.sentryEvents).toHaveLength(1);
    const [event] = backend.sentryEvents;
    expect(event.server_name).toBeUndefined();
    const request = event.breadcrumbs?.find(({ data }) => data?.url === '/api/components/search');
    expect(request?.data).toMatchObject({ method: 'GET', status_code: 200 });
    const report = JSON.stringify(event);
    expect(report).not.toContain(new URL(server.baseUrl()).host);
    expect(report).not.toContain('qualifiers=');
  });

  it('does not report a mistake of the user', async () => {
    const result = await harness.run('list projects');

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Not authenticated');
    expect(result.stderr).not.toMatch(/sentry/i);
    expect(backend.sentrySessionStatuses).toContain('exited');
    expect(backend.sentryEvents).toEqual([]);
  });

  it('writes nothing to stderr when the command succeeds', async () => {
    const result = await harness.run('config list');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(backend.sentrySessionStatuses).toContain('exited');
    expect(backend.sentryEvents).toEqual([]);
  });

  it.each(['command', 'timer', 'rejection'])(
    'sends nothing about a %s crash when the user opted out',
    async (kind) => {
      await harness.run('config set telemetry.enabled false');
      backend.sentrySessionStatuses.length = 0;

      const result = await harness.run(`crash ${kind}`);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('deliberate crash');
      expect(backend.sentrySessionStatuses).toEqual([]);
      expect(backend.sentryEvents).toEqual([]);
    },
  );
});
