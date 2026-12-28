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

// Runs the production Sentry setup of the compiled binary against a fake Sentry server.

import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';
import type { FakeSentryServer } from '../../harness/fake-sentry-server.ts';
import type { CliResult } from '../../harness/types.ts';

// Bun silently skips a quoted preload path, so spaces are escaped instead.
const FAULT_SCRIPT = join(import.meta.dir, '../../resources/injected-fault.ts')
  .replaceAll('\\', '/')
  .replaceAll(' ', '\\ ');

describe('Sentry reporting', () => {
  let harness: TestHarness;
  let sentry: FakeSentryServer;

  beforeEach(async () => {
    harness = await TestHarness.create();
    sentry = harness.newFakeSentryServer();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  function runWithFault(fault: string, extraEnv: Record<string, string> = {}): Promise<CliResult> {
    return harness.run('config list', {
      extraEnv: { BUN_OPTIONS: `--preload ${FAULT_SCRIPT}`, INJECTED_FAULT: fault, ...extraEnv },
    });
  }

  it.each([
    ['timer', 'fatal'],
    ['rejection', 'error'],
  ])('reports an exception that escapes the command from a %s', async (fault, level) => {
    const result = await runWithFault(fault);

    expect(result.stderr).toContain('injected bug');
    expect(result.stderr).not.toMatch(/sentry/i);
    expect(sentry.events).toHaveLength(1);
    expect(sentry.events[0].level).toBe(level as 'fatal' | 'error');
    expect(sentry.events[0].release).toMatch(/^\d+\.\d+\.\d+/);
    expect(sentry.events[0].exception?.values?.[0]).toMatchObject({
      type: 'TypeError',
      value: 'injected bug',
    });
  });

  it('does not report a mistake of the user', async () => {
    const result = await harness.run('list projects');

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Not authenticated');
    expect(result.stderr).not.toMatch(/sentry/i);
    expect(sentry.sessionStatuses).toContain('exited');
    expect(sentry.events).toEqual([]);
  });

  it('writes nothing to stderr when the command succeeds', async () => {
    const result = await harness.run('config list');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(sentry.sessionStatuses).toContain('exited');
    expect(sentry.events).toEqual([]);
  });

  it('sends nothing when the user opted out', async () => {
    await harness.run('config set telemetry.enabled false');
    sentry.sessionStatuses.length = 0;

    const result = await runWithFault('command');

    expect(result.exitCode).toBe(1);
    expect(sentry.sessionStatuses).toEqual([]);
    expect(sentry.events).toEqual([]);
  });
});
