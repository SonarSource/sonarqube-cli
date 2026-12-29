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

// Runs the production delivery path of the compiled binary, from the detached flush worker to
// the HTTP request, against a fake telemetry backend.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TELEMETRY_FLUSH_MODE_ENV } from '@/core/telemetry';

import { readCommandEvents, telemetryEventsPath } from '../../../_common/telemetry-helpers.ts';
import { TestHarness } from '../../harness';
import type { FakeTelemetryServer } from '../../harness/fake-telemetry-server.ts';

const COMMAND_EXECUTED = 'Analytics.Cli.CliCommandExecuted';
const WAIT_MS = 15_000;
const TEST_OPTIONS = { timeout: 45_000 };

async function waitUntil(description: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${description}.`);
    await Bun.sleep(50);
  }
}

describe('telemetry delivery', () => {
  let harness: TestHarness;
  let backend: FakeTelemetryServer;

  beforeEach(async () => {
    harness = await TestHarness.create();
    backend = harness.newFakeTelemetryServer();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  function queueFiles(): string[] {
    const dir = dirname(telemetryEventsPath(harness.sonarUserHome.path));
    return existsSync(dir)
      ? readdirSync(dir).filter((name) => name.startsWith('telemetry-events.'))
      : [];
  }

  function logContains(text: string): boolean {
    const log = join(harness.cliHome.path, 'logs', 'sonarqube-cli.log');
    return existsSync(log) && readFileSync(log, 'utf-8').includes(text);
  }

  /** Returns once the worker has failed to send the event and put it back in the queue. */
  async function runWithUnreachableBackend(command: string): Promise<void> {
    await backend.stop();
    await harness.run(command);
    await waitUntil(
      'the failed event is queued again',
      () =>
        logContains('Telemetry event not sent (send_error)') &&
        queueFiles().join() === 'telemetry-events.ndjson',
    );
  }

  it(
    'delivers the event of a command and empties the queue',
    async () => {
      const result = await harness.run('config list');
      expect(result.exitCode).toBe(0);

      const [request] = await backend.waitForEvents(COMMAND_EXECUTED);
      expect(request.method).toBe('POST');
      expect(request.path).toBe('/cli');
      expect(request.headers.get('content-type')).toBe('application/json');
      expect(request.headers.get('x-api-key')).toBe('loopback');
      expect(request.event.event_payload).toMatchObject({
        command: 'config',
        subcommand: 'list',
        result: 'success',
      });

      await waitUntil('the queue is empty', () => queueFiles().length === 0);
      expect(backend.requests).toHaveLength(1);
    },
    TEST_OPTIONS,
  );

  it(
    'keeps the event when the backend is unreachable and delivers it after the next command',
    async () => {
      await runWithUnreachableBackend('config list');

      const recovered = harness.newFakeTelemetryServer();
      await harness.run('system status');

      const delivered = await recovered.waitForEvents(COMMAND_EXECUTED, 2);
      expect(delivered.map(({ event }) => event.event_payload.command)).toEqual([
        'config',
        'system',
      ]);
      await waitUntil('the queue is empty', () => queueFiles().length === 0);
    },
    TEST_OPTIONS,
  );

  it(
    'delivers the event of an agent hook',
    async () => {
      const result = await harness.runWithStdin(
        'hook agent-turn-start --agent claude',
        JSON.stringify({ session_id: 'delivery-session', cwd: harness.cwd.path }),
      );
      expect(result.exitCode).toBe(0);

      const [request] = await backend.waitForEvents(COMMAND_EXECUTED);
      expect(request.event.event_payload).toMatchObject({
        command: 'hook',
        subcommand: 'agent-turn-start',
        agent_session_id: 'delivery-session',
      });
    },
    TEST_OPTIONS,
  );

  it(
    'sends nothing once the user opted out, even with events already queued',
    async () => {
      await runWithUnreachableBackend('config list');

      const reachable = harness.newFakeTelemetryServer();
      await harness.run('config set telemetry.enabled false');
      await harness.run('config list');
      const flush = await harness.run('flush-telemetry', {
        extraEnv: { [TELEMETRY_FLUSH_MODE_ENV]: '1' },
      });

      expect(flush.exitCode).toBe(0);
      expect(reachable.requests).toEqual([]);
      expect(readCommandEvents(harness.sonarUserHome.path)).toHaveLength(1);
    },
    TEST_OPTIONS,
  );
});
