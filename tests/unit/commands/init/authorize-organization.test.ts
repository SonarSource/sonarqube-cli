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

import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from 'bun:test';

import { ImportApiClient } from '@/commands/import/import-api.ts';
import { authorizeOrganization } from '@/commands/init/steps/bind.ts';
import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { SONARCLOUD_URL } from '@/core/config-constants.ts';
import { okAsync } from '@/core/result.ts';
import { SonarHttpClient } from '@/core/server/http-client.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';

const AUTH = new ResolvedAuth({
  token: 'test-token',
  serverUrl: SONARCLOUD_URL,
  orgKey: 'org',
  connectionType: 'cloud',
  source: 'state',
});
const PLAIN_URL = `${SONARCLOUD_URL}/organizations/org/edit?category=binding`;
const BROWSER_URL = `${PLAIN_URL}&utm_source=sonarqube-cli&utm_medium=cli&utm_campaign=init-org-binding`;

function fakeChild(fail: boolean): childProcess.ChildProcess {
  const child = Object.assign(new EventEmitter(), { unref: () => {} });
  setImmediate(() => child.emit(fail ? 'error' : 'spawn', new Error('Browser unavailable')));
  return child as unknown as childProcess.ChildProcess;
}

describe('authorizeOrganization browser attribution', () => {
  const originalCi = process.env.CI;
  const originalDisableBrowser = process.env.SONARQUBE_CLI_DISABLE_BROWSER;
  let spawnSpy: Mock<typeof childProcess.spawn>;
  let api: ImportApiClient;
  let console: FakeConsole;

  beforeEach(() => {
    process.env.CI = 'false';
    process.env.SONARQUBE_CLI_DISABLE_BROWSER = 'false';
    spawnSpy = spyOn(childProcess, 'spawn').mockReturnValue(fakeChild(false));
    api = new ImportApiClient(new SonarHttpClient(SONARCLOUD_URL, 'test-token'));
    spyOn(api.organizations, 'getOrganizationAlmKey').mockReturnValue(okAsync('github'));
    console = new FakeConsole();
  });

  afterEach(() => {
    spawnSpy.mockRestore();
    if (originalCi === undefined) delete process.env.CI;
    else process.env.CI = originalCi;
    if (originalDisableBrowser === undefined) delete process.env.SONARQUBE_CLI_DISABLE_BROWSER;
    else process.env.SONARQUBE_CLI_DISABLE_BROWSER = originalDisableBrowser;
  });

  it('opens the attributed URL and prints the plain URL', async () => {
    expect(await authorizeOrganization(api, AUTH, 'org', { console, interactive: true })).toBe(
      'github',
    );
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy.mock.calls[0]?.[1]).toContain(BROWSER_URL);
    expect(console.calls.filter((call) => call.method === 'print')).toEqual([
      { method: 'print', args: [`Link the organization to your DevOps platform: ${PLAIN_URL}`] },
    ]);
  });

  it('keeps the fallback URL plain when the browser fails', async () => {
    spawnSpy.mockReturnValue(fakeChild(true));

    expect(await authorizeOrganization(api, AUTH, 'org', { console, interactive: true })).toBe(
      'github',
    );
    expect(spawnSpy.mock.calls[0]?.[1]).toContain(BROWSER_URL);
    expect(console.calls).toContainEqual({
      method: 'print',
      args: [`Link the organization to your DevOps platform: ${PLAIN_URL}`],
    });
    expect(console.calls).toContainEqual({
      method: 'print',
      args: ['Copy the URL above and open it manually'],
    });
    expect(JSON.stringify(console.calls)).not.toContain('utm_');
  });

  it.each(['disabled', 'CI'])('keeps the manual URL plain when opening is %s', async (mode) => {
    process.env.CI = mode === 'CI' ? 'true' : 'false';
    process.env.SONARQUBE_CLI_DISABLE_BROWSER = mode === 'disabled' ? 'true' : 'false';

    expect(await authorizeOrganization(api, AUTH, 'org', { console, interactive: true })).toBe(
      'github',
    );
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(console.calls).toContainEqual({
      method: 'print',
      args: [`Link the organization to your DevOps platform: ${PLAIN_URL}`],
    });
    expect(JSON.stringify(console.calls)).not.toContain('utm_');
  });

  it('does not open a browser when consent is declined', async () => {
    console.queueResponse(false);

    expect(
      await authorizeOrganization(api, AUTH, 'org', { console, interactive: true }),
    ).toBeUndefined();
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(console.calls.some((call) => call.method === 'print')).toBe(false);
  });
});
