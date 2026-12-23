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

import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { takeOtherConnectionNotice } from '@/commands/hook/other-connection-hook-notice.ts';
import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import * as stateManager from '@/core/state/state-manager.ts';
import { ONE_DAY_MS } from '@/core/time/cooldown.ts';

const testSonarUserHome = join(tmpdir(), `sonar-cli-other-connection-test-${Date.now()}`);
const previousSonarUserHome = process.env.SONAR_USER_HOME;
process.env.SONAR_USER_HOME = testSonarUserHome;

const CLOUD = 'https://sonarcloud.io';
const SKIPPED = 'Vortex analysis was skipped: this project uses';

function auth(overrides: { serverUrl?: string; source?: 'state' | 'env' } = {}): ResolvedAuth {
  return new ResolvedAuth({
    token: 'token',
    serverUrl: CLOUD,
    orgKey: 'my-org',
    connectionType: 'cloud',
    source: 'state',
    ...overrides,
  });
}

function recordedNotices(): Record<string, string> {
  return stateManager.loadState().config.otherConnectionNotices ?? {};
}

function seedNotices(notices: Record<string, string>): void {
  stateManager.updateState((state) => {
    state.config.otherConnectionNotices = notices;
  });
}

describe('takeOtherConnectionNotice', () => {
  beforeEach(() => {
    rmSync(testSonarUserHome, { recursive: true, force: true });
  });
  afterAll(() => {
    rmSync(testSonarUserHome, { recursive: true, force: true });
    if (previousSonarUserHome === undefined) delete process.env.SONAR_USER_HOME;
    else process.env.SONAR_USER_HOME = previousSonarUserHome;
  });

  it('suggests logging in when the project records another server', () => {
    const notice = takeOtherConnectionNotice({ serverUrl: 'https://sonar.other.example' }, auth());

    expect(notice).toBe(
      `${SKIPPED} https://sonar.other.example, but you are connected to ${CLOUD} (organization my-org). Run 'sonar auth login' if you trust the project's server.`,
    );
  });

  it('suggests switching organization when only the organization differs', () => {
    const notice = takeOtherConnectionNotice(
      { serverUrl: `${CLOUD}/`, organization: 'other-org' },
      auth(),
    );

    expect(notice).toBe(
      `${SKIPPED} organization other-org, but you are connected to ${CLOUD} (organization my-org). Run 'sonar auth org other-org' to switch.`,
    );
  });

  it('points to the environment variables instead of login when they set the connection', () => {
    const notice = takeOtherConnectionNotice(
      { serverUrl: 'https://sonar.other.example' },
      auth({ source: 'env' }),
    );

    expect(notice).toContain('SONARQUBE_CLI_TOKEN');
    expect(notice).not.toContain('sonar auth login');
  });

  it('points to the organization variable when the environment sets another organization', () => {
    const notice = takeOtherConnectionNotice(
      { serverUrl: CLOUD, organization: 'other-org' },
      auth({ source: 'env' }),
    );

    expect(notice).toContain('Set SONARQUBE_CLI_ORG to other-org to switch.');
  });

  it('prints the active server without a trailing slash', () => {
    const notice = takeOtherConnectionNotice(
      { serverUrl: 'https://sonar.other.example' },
      auth({ serverUrl: `${CLOUD}/` }),
    );

    expect(notice).toContain(`connected to ${CLOUD} (organization my-org)`);
  });

  it.each([undefined, 'not a key'])(
    'gives no notice for the active server recorded with organization %s',
    (organization) => {
      const notice = takeOtherConnectionNotice({ serverUrl: CLOUD, organization }, auth());

      expect(notice).toBeUndefined();
    },
  );

  it('gives the same notice once within a day', () => {
    takeOtherConnectionNotice({ serverUrl: 'https://sonar.other.example' }, auth());

    const second = takeOtherConnectionNotice({ serverUrl: 'https://sonar.other.example' }, auth());

    expect(second).toBeUndefined();
  });

  it('gives it again after a day and drops expired entries', () => {
    const expired = new Date(Date.now() - 2 * ONE_DAY_MS).toISOString();
    const pair = `https://sonar.other.example ${CLOUD} (organization my-org)`;
    seedNotices({ [pair]: expired, 'some other pair': expired });

    const notice = takeOtherConnectionNotice({ serverUrl: 'https://sonar.other.example' }, auth());

    expect(notice).toContain(SKIPPED);
    expect(Object.keys(recordedNotices())).toEqual([pair]);
  });

  it('stays silent when another hook recorded the notice after the first check', () => {
    takeOtherConnectionNotice({ serverUrl: 'https://sonar.other.example' }, auth());
    const staleRead = spyOn(stateManager, 'tryLoadState').mockReturnValue(null);

    try {
      const notice = takeOtherConnectionNotice(
        { serverUrl: 'https://sonar.other.example' },
        auth(),
      );

      expect(notice).toBeUndefined();
    } finally {
      staleRead.mockRestore();
    }
  });
});
