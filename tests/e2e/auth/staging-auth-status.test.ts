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

import { TestHarness } from '../../integration/harness';
import {
  createUserToken,
  revokeUserToken,
  STAGING_REGIONS,
  stagingConfig,
} from '../_common/staging';

const TIMEOUT_MS = 60_000;

for (const region of STAGING_REGIONS) {
  const cfg = stagingConfig(region);

  describe.skipIf(!cfg.hasCredentials)(`staging auth status (${region})`, () => {
    let harness: TestHarness;
    let tokenName: string;
    let token: string;

    beforeEach(async () => {
      tokenName = '';
      harness = await TestHarness.create();
      const name = `sonarqube-cli-its-auth-status-${crypto.randomUUID()}`;
      token = await createUserToken(cfg, name);
      tokenName = name;
    }, TIMEOUT_MS);

    afterEach(async () => {
      if (tokenName) {
        await revokeUserToken(cfg, tokenName).catch((error) => {
          console.warn(`[staging-auth-status] teardown failed for token ${tokenName}: ${error}`);
        });
      }
      await harness?.dispose();
    }, TIMEOUT_MS);

    it(
      'reports a saved token as connected, then as invalid once it is revoked',
      async () => {
        const login = await harness.runWithStdin(
          `auth login --with-token --server ${cfg.serverUrl} --org ${cfg.org}`,
          `${token}\n`,
        );
        expect(login.exitCode, login.stderr).toBe(0);

        const connected = await harness.run('auth status --format json');
        expect(connected.exitCode, connected.stderr).toBe(0);
        expect(JSON.parse(connected.stdout)).toEqual({
          status: 'connected',
          server: cfg.serverUrl,
          source: 'OS Keychain',
          org: cfg.org,
        });

        await revokeUserToken(cfg, tokenName);

        const revoked = await harness.run('auth status');
        expect(revoked.exitCode).toBe(1);
        expect(revoked.stdout).toContain('Token invalid');
        expect(revoked.stderr).toContain('Authentication check failed.');
        expect(revoked.stderr).toContain("Run 'sonar auth login' to reauthenticate.");
      },
      TIMEOUT_MS,
    );

    it(
      'reports environment variable credentials as connected, then as invalid once the token is revoked',
      async () => {
        const extraEnv = { ...cfg.cliEnv, SONARQUBE_CLI_TOKEN: token };

        const connected = await harness.run('auth status --format json', { extraEnv });
        expect(connected.exitCode, connected.stderr).toBe(0);
        expect(JSON.parse(connected.stdout)).toEqual({
          status: 'connected',
          server: cfg.serverUrl,
          source: 'env vars:  SONARQUBE_CLI_TOKEN, SONARQUBE_CLI_ORG, SONARQUBE_CLI_SERVER',
          org: cfg.org,
        });

        await revokeUserToken(cfg, tokenName);

        const revoked = await harness.run('auth status', { extraEnv });
        expect(revoked.exitCode).toBe(1);
        expect(revoked.stdout).toContain('Token invalid');
        expect(revoked.stderr).toContain('Authentication check failed.');
        expect(revoked.stderr).toContain('Set SONARQUBE_CLI_TOKEN to a valid token.');
      },
      TIMEOUT_MS,
    );

    it(
      'rejects a login with a revoked token',
      async () => {
        await revokeUserToken(cfg, tokenName);

        const login = await harness.runWithStdin(
          `auth login --with-token --server ${cfg.serverUrl} --org ${cfg.org}`,
          `${token}\n`,
        );
        expect(login.exitCode).toBe(1);
        expect(login.stderr).toContain(`The supplied token is invalid for ${cfg.serverUrl}.`);
      },
      TIMEOUT_MS,
    );
  });
}
