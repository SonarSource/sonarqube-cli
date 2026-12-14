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

import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, type Mock, spyOn } from 'bun:test';

import { openBrowser } from '@/core/host/browser.ts';

const URL = 'https://example.test/authorize';
const RESOLVE_WITHIN_MS = 1000;

const OPENERS: Partial<Record<NodeJS.Platform, { command: string; args: string[] }>> = {
  darwin: { command: 'open', args: [URL] },
  win32: { command: 'rundll32', args: ['url.dll,FileProtocolHandler', URL] },
};
const OPENER = OPENERS[process.platform] ?? { command: 'xdg-open', args: [URL] };

/** A child that only emits `event` (with `error` as payload when given), never `exit`. */
function fakeChild(event: 'spawn' | 'error', error?: Error): childProcess.ChildProcess {
  const emitter = Object.assign(new EventEmitter(), { unref: () => {} });
  setImmediate(() => emitter.emit(event, error));
  return emitter as unknown as childProcess.ChildProcess;
}

/** Rejects when `promise` is still pending after `ms`; the timer also keeps the runner's event loop alive. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function errorWithCode(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawn failed: ${code}`), { code });
}

describe('openBrowser()', () => {
  let spawnSpy: Mock<typeof childProcess.spawn> | undefined;

  afterEach(() => {
    spawnSpy?.mockRestore();
  });

  it('resolves once the opener starts, without waiting for it to exit', async () => {
    spawnSpy = spyOn(childProcess, 'spawn').mockReturnValue(fakeChild('spawn'));

    await within(
      openBrowser(URL),
      RESOLVE_WITHIN_MS,
      'openBrowser did not resolve after the opener started',
    );

    // Another suite's module mock can leave its own calls on the shared spawn, so look for ours.
    const call = spawnSpy.mock.calls.find((args: unknown[]) => args[0] === OPENER.command);
    expect(call).toEqual([
      OPENER.command,
      OPENER.args,
      expect.objectContaining({ detached: true, stdio: 'ignore' }),
    ]);
  });

  it('rejects when the opener is not installed', async () => {
    spawnSpy = spyOn(childProcess, 'spawn').mockReturnValue(
      fakeChild('error', errorWithCode('ENOENT')),
    );

    // eslint-disable-next-line @typescript-eslint/await-thenable
    await expect(openBrowser(URL)).rejects.toThrow(`${OPENER.command} not found on this system`);
  });

  it('rejects with the error when the opener cannot start', async () => {
    spawnSpy = spyOn(childProcess, 'spawn').mockReturnValue(
      fakeChild('error', errorWithCode('EACCES')),
    );

    // eslint-disable-next-line @typescript-eslint/await-thenable
    await expect(openBrowser(URL)).rejects.toThrow('spawn failed: EACCES');
  });
});
