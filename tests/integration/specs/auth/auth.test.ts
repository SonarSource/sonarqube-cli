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

// Integration tests for `sonar auth login`, `auth logout`, and `auth status`

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { ENV_ORG, ENV_SERVER, ENV_TOKEN } from '@/core/auth/auth-resolver.ts';
import { generateKeychainAccount } from '@/core/host/keychain.ts';

import {
  type InteractiveSession,
  IS_WINDOWS,
  type RunInteractiveOptions,
  TestHarness,
} from '../../harness';
import { stripControlSequences } from '../../harness/interactive-session.ts';
import { initGitRepo } from '../hook/git-test-helpers.ts';

const CALLBACK_VALIDATION_TIMEOUT_MS = 5000;
const CALLBACK_POLL_INTERVAL_MS = 10;

async function acceptServerTrust(session: InteractiveSession): Promise<void> {
  await session.waitText('Connect to:');
  session.write('y');
}

async function confirmTrust(
  harness: TestHarness,
  command: string,
  options?: RunInteractiveOptions,
) {
  const session = harness.runInteractive(command, options);
  await acceptServerTrust(session);
  return session.waitFinish();
}

async function declineTrust(
  harness: TestHarness,
  command: string,
  options?: RunInteractiveOptions,
) {
  const session = harness.runInteractive(command, options);
  await session.decline('Connect to:');
  return session.waitFinish();
}

function visibleLines(text: string): string[] {
  return stripControlSequences(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function expectVisibleLine(text: string, line: string): void {
  expect(visibleLines(text)).toContain(line);
}

/** The question is a whole prompt, so a longer question that merely starts the same way does not match. */
function expectQuestion(text: string, message: string): void {
  const pattern = new RegExp(`(?:^|\\s)${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
  expect(visibleLines(text).some((line) => pattern.test(line))).toBe(true);
}

type PickerRow = [name: string, key: string, status: 'active' | 'Admin' | 'Member'];

const PICKER_ORGS = [
  { key: 'my-org', name: 'My Org', actions: { admin: true } },
  { key: 'my-org-2', name: 'My Org 2', actions: { admin: false } },
  { key: 'my-org-3', name: 'My Org 3', actions: { admin: false } },
];

const ROWS_API_ORDER: PickerRow[] = [
  ['My Org', 'my-org', 'Admin'],
  ['My Org 2', 'my-org-2', 'Member'],
  ['My Org 3', 'my-org-3', 'Member'],
];

const ROWS_ACTIVE_FIRST: PickerRow[] = [
  ['My Org 3', 'my-org-3', 'active'],
  ['My Org', 'my-org', 'Admin'],
  ['My Org 2', 'my-org-2', 'Member'],
];

const PICKER_STATUS_CASES: Array<[string, string | undefined, PickerRow[], string]> = [
  ['marks the active organization and lists it first', 'my-org-3', ROWS_ACTIVE_FIRST, 'my-org-3'],
  ['lists statuses in API order without a stored connection', undefined, ROWS_API_ORDER, 'my-org'],
  [
    'marks nothing when the stored organization is not a membership',
    'other-org',
    ROWS_API_ORDER,
    'my-org',
  ],
];

function runLoginPicker(harness: TestHarness, serverUrl: string) {
  return harness.runInteractive(`auth login --server ${serverUrl}`, {
    extraEnv: {
      SONARQUBE_CLI_MOCK_TTY: '1',
      SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
      SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
    },
    browserToken: 'my-token',
  });
}

async function selectManualOrganization(
  session: ReturnType<TestHarness['runInteractive']>,
  rows: PickerRow[] = ROWS_API_ORDER,
) {
  await session.waitText('Select an organization');
  await session.waitText(new RegExp(`› ${toRowSource(rows[0])}`));
  for (const row of rows.slice(1)) {
    session.keyDown();
    await session.waitText(new RegExp(`› ${toRowSource(row)}`));
  }
  session.keyDown();
  await session.waitText('› Enter organization key manually');
  session.keyEnter();
  await session.waitText('?  Enter organization key');
}

function toRowSource([name, key, status]: PickerRow): string {
  return `${name}\\s+${key}\\s+\\S*${status}`;
}

function pickerRowsSource(rows: PickerRow[]): string {
  return rows.map(toRowSource).join('[^\\n]*\\n\\s*');
}

function hasActiveRow(rows: PickerRow[]): boolean {
  return rows.some(([, , status]) => status === 'active');
}

function readKeychainTokens(keychainFile: string): Record<string, string> {
  try {
    const store = JSON.parse(readFileSync(keychainFile, 'utf-8')) as {
      tokens: Record<string, string>;
    };
    return store.tokens;
  } catch {
    return {};
  }
}

function readKeychainToken(keychainFile: string, account: string): string | undefined {
  return readKeychainTokens(keychainFile)[account];
}

describe('auth login', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'exits with code 2 when --server is not a valid URL',
    async () => {
      const result = await harness.run('auth login --server not-a-url');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('Invalid server URL');
    },
    { timeout: 15000 },
  );

  it(
    'saves token to keychain and state after browser login',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-login-token').start();

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'my-login-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Authentication successful');

      const account = generateKeychainAccount(server.baseUrl());
      expect(readKeychainToken(harness.keychainJsonFile, account)).toBe('my-login-token');

      // Verify state.json has a connection
      const state = harness.stateJsonFile.asJson();
      expect(state.auth.connections.length).toBeGreaterThan(0);
      expect(state.auth.connections[0].serverUrl).toBe(server.baseUrl());
    },
    { timeout: 15000 },
  );

  it(
    'ignores an invalid browser callback and accepts a valid manual token',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-login-token').start();
      const session = harness.runInteractive(`auth login --server ${server.baseUrl()}`, {
        extraEnv: { CI: 'false' },
        browserToken: 'invalid-browser-token',
      });

      await acceptServerTrust(session);
      await session.waitText('Waiting for authorization');
      const callbackDeadline = Date.now() + CALLBACK_VALIDATION_TIMEOUT_MS;
      while (
        !server
          .getRecordedRequests()
          .some(
            (request) =>
              request.path === '/api/authentication/validate' &&
              request.headers.authorization === 'Bearer invalid-browser-token',
          )
      ) {
        if (Date.now() >= callbackDeadline) {
          throw new Error('The invalid browser callback token was not validated');
        }
        await new Promise((resolve) => setTimeout(resolve, CALLBACK_POLL_INTERVAL_MS));
      }
      session.write('my-login-token');
      session.keyEnter();
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Authentication successful');
      expect(result.stdout).toContain(
        'Automatic browser opening is disabled; copy the URL above and open it manually',
      );
      expect(result.stdout).not.toContain('Press Enter to open the browser');
      expect(
        server
          .getRecordedRequests()
          .filter((request) => request.path === '/api/authentication/validate').length,
      ).toBeGreaterThanOrEqual(2);
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 1 in CI when the browser callback token is invalid',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-login-token').start();

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'invalid-browser-token',
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('The token delivered by the browser could not be validated.');
    },
    { timeout: 15000 },
  );

  it(
    'persists tokenName returned by the browser auth callback',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('browser-login-token').start();

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'browser-login-token',
        browserTokenName: 'cli-browser-token',
      });

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as {
        auth: { connections: Array<{ tokenName?: string; serverUrl: string }> };
      };
      expect(state.auth.connections[0].serverUrl).toBe(server.baseUrl());
      expect(state.auth.connections[0].tokenName).toBe('cli-browser-token');
    },
    { timeout: 15000 },
  );

  it(
    'preserves tokenName when re-authenticating with the existing keychain token',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('browser-login-token').start();

      harness
        .state()
        .withActiveConnection(server.baseUrl())
        .withTokenName('cli-browser-token')
        .withKeychainToken(server.baseUrl(), 'browser-login-token');

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`);

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as {
        auth: { connections: Array<{ tokenName?: string; serverUrl: string }> };
      };
      expect(state.auth.connections[0].serverUrl).toBe(server.baseUrl());
      expect(state.auth.connections[0].tokenName).toBe('cli-browser-token');
    },
    { timeout: 15000 },
  );

  it(
    'warns that login replaces the connection to another server',
    async () => {
      const previousServer = await harness.newFakeServer().start();
      const server = await harness.newFakeServer().withAuthToken('new-token').start();
      harness
        .state()
        .withActiveConnection(previousServer.baseUrl())
        .withKeychainToken(previousServer.baseUrl(), 'previous-token');

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'new-token',
      });

      expect(result.exitCode).toBe(0);
      expect(stripControlSequences(result.stdout + result.stderr)).toContain(
        `Logging in to ${server.baseUrl()} replaces your saved connection to ${previousServer.baseUrl()}.`,
      );
    },
    { timeout: 15000 },
  );

  it(
    'warns about the replaced connection before the trust question is answered',
    async () => {
      const server = await harness.newFakeServer().start();
      harness.state().withActiveConnection('https://previous.example.com');

      const result = await declineTrust(harness, `auth login --server ${server.baseUrl()}`);

      expect(stripControlSequences(result.stdout + result.stderr)).toContain(
        `Logging in to ${server.baseUrl()} replaces your saved connection to https://previous.example.com.`,
      );
    },
    { timeout: 15000 },
  );

  it.each([
    ['there is no saved connection', false],
    ['the server is the saved one', true],
  ] as const)(
    'does not warn about replacing a connection when %s',
    async (_case, hasConnection) => {
      const server = await harness.newFakeServer().withAuthToken('new-token').start();
      if (hasConnection) harness.state().withActiveConnection(`${server.baseUrl()}/`);

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'new-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('replaces your saved connection');
    },
    { timeout: 15000 },
  );

  it(
    'does not reuse a hostname token for a different server port',
    async () => {
      const previousServer = await harness.newFakeServer().start();
      const requestedServer = await harness.newFakeServer().withAuthToken('new-token').start();
      harness
        .state()
        .withActiveConnection(previousServer.baseUrl())
        .withKeychainToken(previousServer.baseUrl(), 'previous-token');

      const result = await confirmTrust(
        harness,
        `auth login --server ${requestedServer.baseUrl()}`,
        { browserToken: 'new-token' },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`Authenticating with: ${requestedServer.baseUrl()}`);
      expect(result.stdout).not.toContain('Already authenticated on');
      expect(
        readKeychainToken(
          harness.keychainJsonFile,
          generateKeychainAccount(requestedServer.baseUrl()),
        ),
      ).toBe('new-token');
    },
    { timeout: 15000 },
  );

  it(
    'reuses a token when the recorded server URL has an extra trailing slash',
    async () => {
      const server = await harness.newFakeServer().start();
      harness
        .state()
        .withActiveConnection(`${server.baseUrl()}/`)
        .withTokenName('recorded-token-name')
        .withKeychainToken(server.baseUrl(), 'recorded-token');

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`Already authenticated on ${server.baseUrl()}.`);
      expect(result.stdout).not.toContain('Authenticating with:');
      const state = harness.stateJsonFile.asJson() as {
        auth: { connections: Array<{ tokenName?: string }> };
      };
      expect(state.auth.connections[0].tokenName).toBe('recorded-token-name');
    },
    { timeout: 15000 },
  );

  it(
    'preserves tokenName when the stored token is reused for another organization',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('stored-token')
        .withOrganizations([
          { key: 'org-a', name: 'Org A' },
          { key: 'org-b', name: 'Org B' },
        ])
        .start();
      harness
        .state()
        .withActiveConnection(server.baseUrl(), 'cloud', 'org-a')
        .withTokenName('cli-browser-token')
        .withKeychainToken(server.baseUrl(), 'stored-token');

      const result = await harness.run(`auth login --server ${server.baseUrl()} --org org-b`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
      });

      expect(result.exitCode).toBe(0);
      const connection = harness.stateJsonFile.asJson().auth.connections[0] as {
        orgKey?: string;
        tokenName?: string;
      };
      expect(connection).toMatchObject({ orgKey: 'org-b', tokenName: 'cli-browser-token' });
    },
    { timeout: 15000 },
  );

  it(
    'switches organization and points to `auth org` when --org is passed and the stored token is reused',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('stored-token')
        .withOrganizations([
          { key: 'org-a', name: 'Org A' },
          { key: 'org-b', name: 'Org B' },
        ])
        .start();
      harness
        .state()
        .withActiveConnection(server.baseUrl(), 'cloud', 'org-a')
        .withTokenName('cli-browser-token')
        .withKeychainToken(server.baseUrl(), 'stored-token');

      const result = await harness.run(`auth login --server ${server.baseUrl()} --org org-b`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`Already authenticated on ${server.baseUrl()}.`);
      expect(result.stdout).toContain('→ Next time, switch directly: sonar auth org <org>');
      expect(result.stdout).toContain("Switched to 'org-b'");
      expect(result.stdout).not.toContain('Authentication successful');
      const connections = harness.stateJsonFile.asJson().auth.connections as Array<{
        orgKey?: string;
        tokenName?: string;
      }>;
      expect(connections).toHaveLength(1);
      expect(connections[0]).toMatchObject({ orgKey: 'org-b', tokenName: 'cli-browser-token' });
      expect(
        readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
      ).toBe('stored-token');
      expect(
        server
          .getRecordedRequests()
          .filter((request) => request.path === '/api/user_tokens/revoke'),
      ).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'reports the active organization without switching when --org names it and the stored token is reused',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('stored-token')
        .withOrganizations([{ key: 'org-a', name: 'Org A' }])
        .start();
      harness
        .state()
        .withActiveConnection(server.baseUrl(), 'cloud', 'org-a')
        .withTokenName('cli-browser-token')
        .withKeychainToken(server.baseUrl(), 'stored-token');

      const result = await harness.run(`auth login --server ${server.baseUrl()} --org org-a`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Already using organization: org-a');
      expect(result.stdout).not.toContain('Switched to');
      expect(result.stdout).not.toContain('sonar auth org');
      const connections = harness.stateJsonFile.asJson().auth.connections as Array<{
        orgKey?: string;
        tokenName?: string;
      }>;
      expect(connections).toHaveLength(1);
      expect(connections[0]).toMatchObject({ orgKey: 'org-a', tokenName: 'cli-browser-token' });
    },
    { timeout: 15000 },
  );

  describe('when the stored token is reused and the account is not a member of --org', () => {
    async function startReusedLoginServer() {
      const server = await harness
        .newFakeServer()
        .withAuthToken('stored-token')
        .withOrganizations([{ key: 'org-a', name: 'Org A' }])
        .start();
      harness
        .state()
        .withActiveConnection(server.baseUrl(), 'cloud', 'org-a')
        .withTokenName('cli-browser-token')
        .withKeychainToken(server.baseUrl(), 'stored-token');
      return server;
    }

    function cloudUrlEnv(serverUrl: string) {
      return {
        SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
        SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
      };
    }

    function expectLoginLeftUntouched(server: { baseUrl(): string }) {
      const connections = harness.stateJsonFile.asJson().auth.connections as Array<{
        orgKey?: string;
        tokenName?: string;
      }>;
      expect(connections).toHaveLength(1);
      expect(connections[0]).toMatchObject({ orgKey: 'org-a', tokenName: 'cli-browser-token' });
      expect(
        readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
      ).toBe('stored-token');
    }

    it(
      'fails without switching and leaves the login untouched',
      async () => {
        const server = await startReusedLoginServer();

        const result = await harness.run(`auth login --server ${server.baseUrl()} --org org-b`, {
          extraEnv: cloudUrlEnv(server.baseUrl()),
        });

        expect(result.exitCode).toBe(1);
        expect(result.stdout).toContain("Your account isn't a member of 'org-b'.");
        expect(result.stdout).toContain('Active organization unchanged: org-a');
        expect(result.stderr).toContain("Could not switch to 'org-b'");
        expect(result.stderr).toContain(
          "Check the organization key, or ask an org admin to add you. To use another account, run 'sonar auth logout', then 'sonar auth login --org org-b'.",
        );
        expect(result.stdout).not.toContain('Switched to');
        expect(result.stdout).not.toContain('Sign in with a different account?');
        expectLoginLeftUntouched(server);
        expect(
          server
            .getRecordedRequests()
            .filter((request) => request.path === '/api/user_tokens/revoke'),
        ).toHaveLength(0);
      },
      { timeout: 15000 },
    );

    it(
      'reports a failed membership lookup as unverified rather than as a decline',
      async () => {
        const server = await harness
          .newFakeServer()
          .withAuthToken('stored-token')
          .withOrganizationsSearchError(500)
          .start();
        harness
          .state()
          .withActiveConnection(server.baseUrl(), 'cloud', 'org-a')
          .withTokenName('cli-browser-token')
          .withKeychainToken(server.baseUrl(), 'stored-token');

        const result = await harness.run(`auth login --server ${server.baseUrl()} --org org-b`, {
          extraEnv: cloudUrlEnv(server.baseUrl()),
        });

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("Could not verify organization 'org-b'");
        expect(result.stdout).not.toContain("isn't a member");
        expect(result.stderr).not.toContain('Could not switch to');
        expectLoginLeftUntouched(server);
      },
      { timeout: 15000 },
    );

    describe('at a terminal', () => {
      const SIGN_IN_PROMPT = 'Sign in with a different account?';

      async function startTwoAccountServer(newAccountOrgs: Array<{ key: string; name: string }>) {
        const server = await harness
          .newFakeServer()
          .withOrganizationsForToken('stored-token', [{ key: 'org-a', name: 'Org A' }])
          .withOrganizationsForToken('new-token', newAccountOrgs)
          .start();
        harness
          .state()
          .withActiveConnection(server.baseUrl(), 'cloud', 'org-a')
          .withTokenName('cli-browser-token')
          .withKeychainToken(server.baseUrl(), 'stored-token');
        return server;
      }

      function startLogin(server: { baseUrl(): string }) {
        return harness.runInteractive(`auth login --server ${server.baseUrl()} --org org-b`, {
          extraEnv: { ...cloudUrlEnv(server.baseUrl()), SONARQUBE_CLI_MOCK_TTY: '1' },
          browserToken: 'new-token',
          browserTokenName: 'cli-new-token',
        });
      }

      function revokedTokenNames(server: {
        getRecordedRequests(): Array<{ path: string; body?: string }>;
      }) {
        return server
          .getRecordedRequests()
          .filter((request) => request.path === '/api/user_tokens/revoke')
          .map((request) => request.body);
      }

      it(
        'fails like a non-interactive run when the offer is declined',
        async () => {
          const server = await startTwoAccountServer([{ key: 'org-b', name: 'Org B' }]);

          const session = startLogin(server);
          await session.decline(SIGN_IN_PROMPT);
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(1);
          expect(result.stdout).toContain('Active organization unchanged: org-a');
          expect(result.stderr).toContain("Could not switch to 'org-b'");
          expect(result.stdout).not.toContain('Authenticating with:');
          expectLoginLeftUntouched(server);
          expect(revokedTokenNames(server)).toEqual([]);
        },
        { timeout: 15000 },
      );

      it(
        'replaces the login with a fresh one when the offer is accepted and the new account is a member',
        async () => {
          const server = await startTwoAccountServer([{ key: 'org-b', name: 'Org B' }]);

          const session = startLogin(server);
          await session.waitText(SIGN_IN_PROMPT);
          session.write('y');
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain('Authentication successful for:');
          const connections = harness.stateJsonFile.asJson().auth.connections as Array<{
            orgKey?: string;
            tokenName?: string;
          }>;
          expect(connections).toHaveLength(1);
          expect(connections[0]).toMatchObject({ orgKey: 'org-b', tokenName: 'cli-new-token' });
          expect(
            readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
          ).toBe('new-token');
          expect(revokedTokenNames(server)).toEqual(['name=cli-browser-token']);
        },
        { timeout: 15000 },
      );

      it(
        'keeps the old login and revokes the new token when the new account is not a member either',
        async () => {
          const server = await startTwoAccountServer([{ key: 'org-c', name: 'Org C' }]);

          const session = startLogin(server);
          await session.waitText(SIGN_IN_PROMPT);
          session.write('y');
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain("You are not a member of organization 'org-b'.");
          expect(result.stdout).not.toContain('Authentication successful');
          expectLoginLeftUntouched(server);
          expect(revokedTokenNames(server)).toEqual(['name=cli-new-token']);
        },
        { timeout: 15000 },
      );
    });
  });

  it(
    'does not point to `auth org` when --org is not passed',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('stored-token')
        .withOrganizations([{ key: 'org-a', name: 'Org A' }])
        .start();
      harness
        .state()
        .withActiveConnection(server.baseUrl(), 'cloud', 'org-a')
        .withTokenName('cli-browser-token')
        .withKeychainToken(server.baseUrl(), 'stored-token');

      const result = await harness.run(`auth login --server ${server.baseUrl()}`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Already authenticated on');
      expect(result.stdout).not.toContain('sonar auth org');
      const connections = harness.stateJsonFile.asJson().auth.connections as Array<{
        orgKey?: string;
        tokenName?: string;
      }>;
      expect(connections).toHaveLength(1);
      expect(connections[0]).toMatchObject({ orgKey: 'org-a', tokenName: 'cli-browser-token' });
      expect(
        readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
      ).toBe('stored-token');
      expect(
        server
          .getRecordedRequests()
          .filter((request) => request.path === '/api/user_tokens/revoke'),
      ).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'does not point to `auth org` when --org is passed and a new token is generated',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'org-b', name: 'Org B' }])
        .start();

      const result = await harness.run(`auth login --server ${server.baseUrl()} --org org-b`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Authentication successful');
      expect(result.stdout).not.toContain('sonar auth org');
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 1 when organization is not found on SonarCloud',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();

      const result = await harness.run(
        `auth login --org nonexistent-org --server ${server.baseUrl()}`,
        {
          extraEnv: {
            SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
            SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
          },
          browserToken: 'my-token',
        },
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("You are not a member of organization 'nonexistent-org'");
    },
    { timeout: 15000 },
  );

  it(
    'saves token and org when logging in to SonarCloud US',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'us-org', name: 'US Org' }])
        .start();

      const result = await harness.run(`auth login --server ${server.baseUrl()}`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_US_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_US_API_URL: server.baseUrl(),
        },
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Authentication successful');

      const state = harness.stateJsonFile.asJson() as {
        auth: { connections: Array<{ type: string; orgKey: string; region: string }> };
      };
      expect(state.auth.connections[0].type).toBe('cloud');
      expect(state.auth.connections[0].orgKey).toBe('us-org');
      expect(state.auth.connections[0].region).toBe('us');
    },
    { timeout: 15000 },
  );

  it(
    'does not show trust warning when --server is SonarCloud US',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'us-org', name: 'US Org' }])
        .start();

      const result = await harness.run(`auth login --server ${server.baseUrl()}`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_US_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_US_API_URL: server.baseUrl(),
        },
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).not.toContain('Only connect to servers you trust');
    },
    { timeout: 15000 },
  );

  it(
    'preserves telemetry.installationId when logging in to a second server',
    async () => {
      const server1 = await harness.newFakeServer().withAuthToken('tok-1').start();
      const server2 = await harness.newFakeServer().withAuthToken('tok-2').start();

      await confirmTrust(harness, `auth login --server ${server1.baseUrl()}`, {
        browserToken: 'tok-1',
      });
      const { installationId } = (
        harness.stateJsonFile.asJson() as { telemetry: { installationId: string } }
      ).telemetry;

      await confirmTrust(harness, `auth login --server ${server2.baseUrl()}`, {
        browserToken: 'tok-2',
      });
      const stateAfter = harness.stateJsonFile.asJson() as {
        telemetry: { installationId: string };
        auth: { connections: Array<{ serverUrl: string }> };
      };

      expect(stateAfter.telemetry.installationId).toBe(installationId);
      expect(stateAfter.auth.connections[0].serverUrl).toBe(server2.baseUrl());
    },
    { timeout: 15000 },
  );

  it(
    'shows the server-specific trust confirmation when --server is a self-hosted SonarQube Server',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('Only connect to servers you trust');
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()}?`);
    },
    { timeout: 15000 },
  );

  it(
    'cancels login when the --server trust confirmation keeps its default',
    async () => {
      const server = await harness.newFakeServer().start();

      const session = harness.runInteractive(`auth login --server ${server.baseUrl()}`);
      await session.waitText('Connect to:');
      session.keyEnter();
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('Only connect to servers you trust');
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()}?`);
      expect(result.stderr).toContain('Login cancelled');
    },
    { timeout: 15000 },
  );

  it(
    'exits with error when user declines the server-specific trust confirmation for --server',
    async () => {
      const server = await harness.newFakeServer().start();

      const result = await declineTrust(harness, `auth login --server ${server.baseUrl()}`);

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('Only connect to servers you trust');
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()}?`);
      expect(result.stderr).toContain('Login cancelled');
    },
    { timeout: 15000 },
  );

  it(
    'warns and prompts before logging in anyway when SQS env vars are set',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-login-token').start();

      const session = harness.runInteractive(`auth login --server ${server.baseUrl()}`, {
        browserToken: 'my-login-token',
        extraEnv: {
          [ENV_TOKEN]: 'env-token',
          [ENV_SERVER]: 'http://env-sonarqube.example.com',
        },
      });
      await session.waitText('Log in anyway');
      session.write('y');
      await acceptServerTrust(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      const output = result.stdout + result.stderr;
      expect(output).toContain('Environment variable authentication detected');
      expect(output).toContain('This login will be ignored');
      expect(output).toContain("Run 'sonar auth status'");
      expect(output).toContain('Log in anyway and save a token to the keychain?');
      // Login runs to completion once the user opts in.
      expect(output).toContain('Authentication successful');
      // ... but the saved token is moot until the env vars are unset.
      expect(output).toContain(
        'Token saved, but environment variables take precedence and will be used instead.',
      );
      expect(output).toContain(`Unset ${ENV_TOKEN} to use the saved token`);
    },
    { timeout: 15000 },
  );

  it(
    'does not claim a token was saved when --org only switches the organization of the stored login',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('stored-token')
        .withOrganizations([
          { key: 'org-a', name: 'Org A' },
          { key: 'org-b', name: 'Org B' },
        ])
        .start();
      harness
        .state()
        .withActiveConnection(server.baseUrl(), 'cloud', 'org-a')
        .withTokenName('cli-browser-token')
        .withKeychainToken(server.baseUrl(), 'stored-token');

      const session = harness.runInteractive(
        `auth login --server ${server.baseUrl()} --org org-b`,
        {
          extraEnv: {
            SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
            SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
            [ENV_TOKEN]: 'stored-token',
            [ENV_SERVER]: server.baseUrl(),
            [ENV_ORG]: 'org-a',
          },
        },
      );
      await session.waitText('Log in anyway');
      session.write('y');
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      const output = result.stdout + result.stderr;
      expect(output).toContain("Switched to 'org-b'");
      expect(output).not.toContain('Token saved');
    },
    { timeout: 15000 },
  );

  it(
    'cancels login when the user declines to continue with env vars set',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-login-token').start();

      const session = harness.runInteractive(`auth login --server ${server.baseUrl()}`, {
        browserToken: 'my-login-token',
        extraEnv: {
          [ENV_TOKEN]: 'env-token',
          [ENV_SERVER]: 'http://env-sonarqube.example.com',
        },
      });
      await session.decline('Log in anyway');
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Login cancelled');
      // Declined before the server-trust prompt was ever reached.
      expect(result.stdout + result.stderr).not.toContain('Connect to:');
    },
    { timeout: 15000 },
  );

  it(
    'does not warn about environment variable authentication when no env vars are set',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-login-token').start();

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'my-login-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('Environment variable authentication');
    },
    { timeout: 15000 },
  );
});

describe('auth login --with-token', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  const cloudEnv = (baseUrl: string, region: 'eu' | 'us' | 'au' = 'eu'): Record<string, string> => {
    const prefix = region === 'eu' ? '' : `${region.toUpperCase()}_`;
    return {
      [`SONARQUBE_CLI_SONARCLOUD_${prefix}URL`]: baseUrl,
      [`SONARQUBE_CLI_SONARCLOUD_${prefix}API_URL`]: baseUrl,
    };
  };

  it(
    'warns that --with-token replaces the connection to another server',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('piped-token').start();
      harness.state().withActiveConnection('https://previous.example.com');

      const result = await harness.runWithStdin(
        `auth login --with-token --server ${server.baseUrl()}`,
        'piped-token',
      );

      expect(result.exitCode).toBe(0);
      expect(stripControlSequences(result.stdout + result.stderr)).toContain(
        `Logging in to ${server.baseUrl()} replaces your saved connection to https://previous.example.com.`,
      );
    },
    { timeout: 15000 },
  );

  it('imports a SonarQube Server token without starting the browser flow', async () => {
    const server = await harness.newFakeServer().withAuthToken('imported-token').start();

    const result = await harness.runWithStdin(
      `auth login --with-token --server ${server.baseUrl()}`,
      '  imported-token\r\n',
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Authentication successful');
    expect(result.stdout + result.stderr).not.toContain('imported-token');
    expect(result.stdout + result.stderr).not.toContain('Obtaining access token');
    expect(result.stdout + result.stderr).not.toContain('Connect to:');
    expect(
      readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
    ).toBe('imported-token');
  });

  it.each([
    ['eu' as const, 'eu-org'],
    ['us' as const, 'us-org'],
    ['au' as const, 'au-org'],
  ])('imports a SonarQube Cloud %s token for an explicit organization', async (region, org) => {
    const server = await harness
      .newFakeServer()
      .withAuthToken('cloud-token')
      .withOrganizations([{ key: org, name: 'Cloud Org' }])
      .start();

    const result = await harness.runWithStdin(
      `auth login --with-token --server ${server.baseUrl()} --org ${org}`,
      'cloud-token\n',
      { extraEnv: cloudEnv(server.baseUrl(), region) },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`Authentication successful for: ${server.baseUrl()} (${org})`);
    const connection = harness.stateJsonFile.asJson().auth.connections[0] as {
      orgKey?: string;
      region?: string;
    };
    expect(connection.orgKey).toBe(org);
    expect(connection.region).toBe(region);
  });

  it('stores an AU connection for --server https://sonarqube.au --with-token', async () => {
    const server = await harness
      .newFakeServer()
      .withAuthToken('cloud-token')
      .withOrganizations([{ key: 'au-org', name: 'AU Org' }])
      .start();

    const result = await harness.runWithStdin(
      'auth login --with-token --server https://sonarqube.au --org au-org',
      'cloud-token\n',
      { extraEnv: cloudEnv(server.baseUrl(), 'au') },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Authentication successful for: https://sonarqube.au (au-org)');
    const connection = harness.stateJsonFile.asJson().auth.connections[0] as {
      serverUrl?: string;
      orgKey?: string;
      region?: string;
    };
    expect(connection.serverUrl).toBe('https://sonarqube.au');
    expect(connection.orgKey).toBe('au-org');
    expect(connection.region).toBe('au');
  });

  it('rejects a public organization without membership for --with-token', async () => {
    const server = await harness
      .newFakeServer()
      .withAuthToken('cloud-token')
      .withVisibleOrganizations([{ key: 'public-org', name: 'Public Org' }])
      .start();

    const result = await harness.runWithStdin(
      `auth login --with-token --server ${server.baseUrl()} --org public-org`,
      'cloud-token\n',
      { extraEnv: cloudEnv(server.baseUrl()) },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("You are not a member of organization 'public-org'");
  });

  it('replaces an existing token, clears its token name, and refreshes the user identity', async () => {
    const server = await harness
      .newFakeServer()
      .withAuthToken('replacement-token')
      .withCurrentUserId('replacement-user')
      .start();
    harness
      .state()
      .withActiveConnection(server.baseUrl())
      .withTokenName('browser-token-name')
      .withConnectionUserUuid('previous-user')
      .withKeychainToken(server.baseUrl(), 'previous-token');

    const result = await harness.runWithStdin(
      `auth login --with-token --server ${server.baseUrl()}`,
      'replacement-token',
    );

    expect(result.exitCode).toBe(0);
    expect(
      readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
    ).toBe('replacement-token');
    const connection = harness.stateJsonFile.asJson().auth.connections[0] as {
      tokenName?: string;
      userUuid?: string;
    };
    expect(connection.tokenName).toBeUndefined();
    expect(connection.userUuid).toBe('replacement-user');
  });

  it('revokes the previous server token when the replacement is for another organization', async () => {
    const server = await harness
      .newFakeServer()
      .withAuthToken('replacement-token')
      .withOrganizations([
        { key: 'org-a', name: 'Org A' },
        { key: 'org-b', name: 'Org B' },
      ])
      .start();
    harness
      .state()
      .withActiveConnection(server.baseUrl(), 'cloud', 'org-a')
      .withTokenName('browser-token-name')
      .withKeychainToken(server.baseUrl(), 'previous-token');

    const result = await harness.runWithStdin(
      `auth login --with-token --server ${server.baseUrl()} --org org-b`,
      'replacement-token',
      { extraEnv: cloudEnv(server.baseUrl()) },
    );

    expect(result.exitCode).toBe(0);
    const revokes = server
      .getRecordedRequests()
      .filter((request) => request.path === '/api/user_tokens/revoke');
    expect(revokes.map((request) => request.body)).toEqual(['name=browser-token-name']);
    expect(
      readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
    ).toBe('replacement-token');
  });

  it('preserves existing credentials when the supplied token is invalid', async () => {
    const server = await harness.newFakeServer().withAuthToken('valid-token').start();
    harness
      .state()
      .withActiveConnection(server.baseUrl())
      .withTokenName('browser-token-name')
      .withKeychainToken(server.baseUrl(), 'previous-token');

    const result = await harness.runWithStdin(
      `auth login --with-token --server ${server.baseUrl()}`,
      'invalid-token',
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('The supplied token is invalid');
    expect(result.stdout + result.stderr).not.toContain('invalid-token');
    expect(
      readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
    ).toBe('previous-token');
    expect(harness.stateJsonFile.asJson().auth.connections[0].tokenName).toBe('browser-token-name');
  });

  it('preserves existing credentials and does not revoke the token when the organization is inaccessible', async () => {
    const server = await harness.newFakeServer().withAuthToken('replacement-token').start();
    harness
      .state()
      .withActiveConnection(server.baseUrl(), 'cloud', 'missing-org')
      .withTokenName('browser-token-name')
      .withKeychainToken(server.baseUrl(), 'previous-token');

    const result = await harness.runWithStdin(
      `auth login --with-token --server ${server.baseUrl()} --org missing-org`,
      'replacement-token',
      { extraEnv: cloudEnv(server.baseUrl()) },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("You are not a member of organization 'missing-org'");
    expect(result.stdout + result.stderr).not.toContain('replacement-token');
    expect(
      readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
    ).toBe('previous-token');
    expect(
      server.getRecordedRequests().filter((request) => request.path === '/api/user_tokens/revoke'),
    ).toHaveLength(0);
  });

  it('reports a validation failure when the server is unreachable', async () => {
    const server = await harness.newFakeServer().start();
    const serverUrl = server.baseUrl();
    await server.stop();
    harness
      .state()
      .withActiveConnection(serverUrl)
      .withTokenName('browser-token-name')
      .withKeychainToken(serverUrl, 'previous-token');

    const result = await harness.runWithStdin(
      `auth login --with-token --server ${serverUrl}`,
      'unreachable-token',
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Could not validate the supplied token');
    expect(result.stdout + result.stderr).not.toContain('unreachable-token');
    expect(readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(serverUrl))).toBe(
      'previous-token',
    );
    expect(harness.stateJsonFile.asJson().auth.connections[0].tokenName).toBe('browser-token-name');
  });

  it('removes an imported token locally without a server revocation request', async () => {
    const server = await harness.newFakeServer().withAuthToken('imported-token').start();
    const login = await harness.runWithStdin(
      `auth login --with-token --server ${server.baseUrl()}`,
      'imported-token',
    );
    expect(login.exitCode).toBe(0);

    const logout = await harness.run('auth logout');

    expect(logout.exitCode).toBe(0);
    expect(
      server.getRecordedRequests().filter((request) => request.path === '/api/user_tokens/revoke'),
    ).toHaveLength(0);
    expect(
      readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
    ).toBeUndefined();
  });
});

const LARGE_ORG_TOTAL = 200;

describe('auth login — organization selection', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'auto-selects the single org when user is a member of exactly one organization',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .start();

      const result = await harness.run(`auth login --server ${server.baseUrl()}`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Authentication successful');
      expect(result.stdout).toContain('my-org');

      const state = harness.stateJsonFile.asJson() as {
        auth: { connections: Array<{ orgKey: string }> };
      };
      expect(state.auth.connections[0].orgKey).toBe('my-org');
    },
    { timeout: 15000 },
  );

  it(
    'rejects a public manual org key when the user is not a member',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations(PICKER_ORGS)
        .withVisibleOrganizations([{ key: 'open-source-org', name: 'Open Source Org' }])
        .start();

      const session = runLoginPicker(harness, server.baseUrl());
      await selectManualOrganization(session);
      session.write('open-source-org');
      session.keyEnter();
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("You are not a member of organization 'open-source-org'");
    },
    { timeout: 15000 },
  );

  it('fails without a prompt when the token has no organization memberships', async () => {
    const server = await harness.newFakeServer().withAuthToken('my-token').start();

    const result = await harness.run(`auth login --server ${server.baseUrl()}`, {
      extraEnv: {
        SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
        SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
      },
      browserToken: 'my-token',
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('You are not a member of any organization.');
    expect(result.stdout).not.toContain('Enter organization key');
  });

  it(
    'exits with error when user cancels the organization prompt',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations(PICKER_ORGS)
        .start();

      const session = runLoginPicker(harness, server.baseUrl());
      await selectManualOrganization(session);
      session.keyCtrlC();
      const result = await session.waitFinish();

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('Organization selection cancelled');
    },
    { timeout: 15000 },
  );

  it('exits with error when user enters an empty organization key', async () => {
    const server = await harness
      .newFakeServer()
      .withAuthToken('my-token')
      .withOrganizations(PICKER_ORGS)
      .start();

    const session = runLoginPicker(harness, server.baseUrl());
    await selectManualOrganization(session);
    session.keyEnter();
    const result = await session.waitFinish();

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Organization key is required');
  });

  it('lets user select an organization from a list when user is a member of multiple organizations', async () => {
    const server = await harness
      .newFakeServer()
      .withAuthToken('my-token')
      .withOrganizations([
        { key: 'my-org', name: 'My Org' },
        { key: 'my-org-2', name: 'My Org 2' },
      ])
      .start();

    const session = harness.runInteractive(`auth login --server ${server.baseUrl()}`, {
      extraEnv: {
        SONARQUBE_CLI_MOCK_TTY: '1',
        SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
        SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
      },
      browserToken: 'my-token',
    });
    await session.waitText('Select an organization');
    session.keyDown();
    session.keyEnter();
    const result = await session.waitFinish();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      `Authentication successful for: ${server.baseUrl()} (my-org-2)`,
    );
  });

  it.each(PICKER_STATUS_CASES)(
    'picker %s',
    async (_title, activeOrg, expectedRows, firstOptionKey) => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations(PICKER_ORGS)
        .start();
      if (activeOrg) {
        harness.withAuth(server.baseUrl(), 'my-token', activeOrg);
      }

      const session = runLoginPicker(harness, server.baseUrl());
      await session.waitText('Select an organization');
      session.keyEnter();
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(new RegExp(pickerRowsSource(expectedRows)));
      expect(/\bactive\b/.test(result.stdout)).toBe(hasActiveRow(expectedRows));
      expect(result.stdout).toContain(
        `Authentication successful for: ${server.baseUrl()} (${firstOptionKey})`,
      );
    },
  );

  it('keeps manual entry after organization rows when the active organization moves first', async () => {
    const server = await harness
      .newFakeServer()
      .withAuthToken('my-token')
      .withOrganizations(PICKER_ORGS)
      .start();
    harness.withAuth(server.baseUrl(), 'my-token', 'my-org-3');

    const session = runLoginPicker(harness, server.baseUrl());
    await selectManualOrganization(session, ROWS_ACTIVE_FIRST);
    session.write('my-org-2');
    session.keyEnter();
    const result = await session.waitFinish();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(
      new RegExp(
        `${pickerRowsSource(ROWS_ACTIVE_FIRST)}[^\\n]*\\n\\s*Enter organization key manually`,
      ),
    );
    expect(result.stdout).toContain(
      `Authentication successful for: ${server.baseUrl()} (my-org-2)`,
    );
  });

  it('shows a message when user is a member of more than 10 organizations', async () => {
    const server = await harness
      .newFakeServer()
      .withAuthToken('my-token')
      .withOrganizations(
        Array.from({ length: 10 }, (_, i) => ({ key: `org-${i}`, name: `Org ${i}` })),
      )
      .withOrganizationTotal(LARGE_ORG_TOTAL)
      .start();

    const session = harness.runInteractive(`auth login --server ${server.baseUrl()}`, {
      extraEnv: {
        SONARQUBE_CLI_MOCK_TTY: '1',
        SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
        SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
      },
      browserToken: 'my-token',
    });
    await session.waitText('Select an organization');
    session.keyDown();
    session.keyDown();
    session.keyEnter();
    const result = await session.waitFinish();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      `Showing first 10 of ${LARGE_ORG_TOTAL} organizations. Use manual entry to select a different organization.`,
    );
    expect(result.stdout).toContain(`Authentication successful for: ${server.baseUrl()} (org-2)`);
  });

  it('should remove the "waiting for authorization..." line when token is received', async () => {
    const server = await harness
      .newFakeServer()
      .withAuthToken('my-token')
      .withOrganizations([
        { key: 'my-org', name: 'My Org' },
        { key: 'my-org-2', name: 'My Org 2' },
      ])
      .start();

    const session = harness.runInteractive(`auth login --server ${server.baseUrl()}`, {
      extraEnv: {
        SONARQUBE_CLI_MOCK_TTY: '1',
        SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
        SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
      },
      browserToken: 'my-token',
    });
    await session.waitText('Select an organization');
    session.keyDown();
    session.keyEnter();
    const result = await session.waitFinish();

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      `Authentication successful for: ${server.baseUrl()} (my-org-2)`,
    );
    expect(result.stdout).not.toContain('Waiting for authorization...');
  });

  it(
    'uses organization from sonar-project.properties when --org is not specified',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .start();

      const propertiesFile = join(harness.cwd.path, 'sonar-project.properties');
      harness.cwd.writeFile(
        'sonar-project.properties',
        `sonar.host.url=${server.baseUrl()}\nsonar.organization=my-org\n`,
      );

      const result = await harness.run('auth login', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expectVisibleLine(
        result.stdout,
        `Found sonar-project.properties (${propertiesFile}): server=${server.baseUrl()}, org=my-org`,
      );
      expectVisibleLine(result.stdout, `Using organization from ${propertiesFile}: my-org`);
      expectVisibleLine(
        result.stdout,
        `✅ Authentication successful for: ${server.baseUrl()} (my-org)`,
      );
      expect(stripControlSequences(result.stdout + result.stderr)).not.toContain('Connect to:');
      expect(stripControlSequences(result.stdout + result.stderr)).not.toContain('from config:');
    },
    { timeout: 15000 },
  );
});

describe('auth login — organization validation', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  const cloudEnv = (baseUrl: string) => ({
    SONARQUBE_CLI_SONARCLOUD_URL: baseUrl,
    SONARQUBE_CLI_SONARCLOUD_API_URL: baseUrl,
  });

  it(
    'rejects a public organization the user is not a member of',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .withVisibleOrganizations([{ key: 'public-org', name: 'Public Org' }])
        .start();

      const result = await harness.run(`auth login --org public-org --server ${server.baseUrl()}`, {
        extraEnv: cloudEnv(server.baseUrl()),
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("You are not a member of organization 'public-org'");
    },
    { timeout: 15000 },
  );

  it(
    'rejects a manually entered organization that does not exist',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations(PICKER_ORGS)
        .start();

      const session = runLoginPicker(harness, server.baseUrl());
      await selectManualOrganization(session);
      session.write('hgfjhgfhj');
      session.keyEnter();
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("You are not a member of organization 'hgfjhgfhj'");
    },
    { timeout: 15000 },
  );

  it(
    'falls back to the memberships when a public organization in sonar-project.properties is not a membership',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .withVisibleOrganizations([{ key: 'stale-org', name: 'Public Org' }])
        .start();

      const propertiesFile = join(harness.cwd.path, 'sonar-project.properties');
      harness.cwd.writeFile(
        'sonar-project.properties',
        `sonar.host.url=${server.baseUrl()}\nsonar.organization=stale-org\n`,
      );

      // Nothing is asked here, so the fallback works on piped stdin as well as on a terminal.
      const result = await harness.run('auth login', {
        extraEnv: cloudEnv(server.baseUrl()),
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expectVisibleLine(
        result.stdout,
        `Found sonar-project.properties (${propertiesFile}): server=${server.baseUrl()}, org=stale-org`,
      );
      expectVisibleLine(
        result.stderr,
        `⚠️  You are not a member of organization 'stale-org' from ${propertiesFile}.`,
      );
      expectVisibleLine(result.stdout, 'Using organization (only member): my-org');
    },
    { timeout: 15000 },
  );

  it(
    'rejects an organization from sonar-project.properties when the lookup fails',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizationsSearchError(500)
        .start();

      harness.cwd.writeFile(
        'sonar-project.properties',
        `sonar.host.url=${server.baseUrl()}\nsonar.organization=stale-org\n`,
      );

      const result = await harness.run('auth login', {
        extraEnv: cloudEnv(server.baseUrl()),
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Could not verify organization 'stale-org'");
    },
    { timeout: 15000 },
  );

  it(
    'reports a failed lookup as unverified rather than as a missing organization',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizationsSearchError(500)
        .start();

      const result = await harness.run(`auth login --org my-org --server ${server.baseUrl()}`, {
        extraEnv: cloudEnv(server.baseUrl()),
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Could not verify organization 'my-org'");
      expect(result.stderr).not.toContain('not a member');
    },
    { timeout: 15000 },
  );

  it(
    'reports a failed membership listing instead of prompting for a key',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizationsSearchError(503)
        .start();

      const result = await harness.run(`auth login --server ${server.baseUrl()}`, {
        extraEnv: cloudEnv(server.baseUrl()),
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Could not list your organizations');
      expect(result.stdout).not.toContain('Enter organization key');
    },
    { timeout: 15000 },
  );

  it(
    'trims a padded --org value instead of failing the lookup on whitespace',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .start();

      const result = await harness.run(
        `auth login --org "  my-org  " --server ${server.baseUrl()}`,
        { extraEnv: cloudEnv(server.baseUrl()), browserToken: 'my-token' },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        `Authentication successful for: ${server.baseUrl()} (my-org)`,
      );
    },
    { timeout: 15000 },
  );

  it(
    'revokes the token it just minted and stores nothing when the organization is rejected',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();

      const result = await harness.run(
        `auth login --org nonexistent-org --server ${server.baseUrl()}`,
        {
          extraEnv: cloudEnv(server.baseUrl()),
          browserToken: 'my-token',
          browserTokenName: 'cli-browser-token',
        },
      );

      expect(result.exitCode).toBe(1);

      const revokes = server
        .getRecordedRequests()
        .filter((r) => r.path === '/api/user_tokens/revoke');
      expect(revokes).toHaveLength(1);
      expect(revokes[0].body).toContain('name=cli-browser-token');

      const state = harness.stateJsonFile.asJson() as {
        auth: { connections: unknown[]; isAuthenticated?: boolean };
      };
      expect(state.auth.connections).toHaveLength(0);
      expect(
        readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
      ).toBeUndefined();
    },
    { timeout: 15000 },
  );

  it(
    'leaves an already-stored token alone when the organization is rejected',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('existing-token').start();
      harness.state().withKeychainToken(server.baseUrl(), 'existing-token');

      const result = await harness.run(
        `auth login --org nonexistent-org --server ${server.baseUrl()}`,
        { extraEnv: cloudEnv(server.baseUrl()), browserToken: 'existing-token' },
      );

      expect(result.exitCode).toBe(1);
      expect(
        server.getRecordedRequests().filter((r) => r.path === '/api/user_tokens/revoke'),
      ).toHaveLength(0);
      expect(
        readKeychainToken(harness.keychainJsonFile, generateKeychainAccount(server.baseUrl())),
      ).toBe('existing-token');
      const state = harness.stateJsonFile.asJson() as { auth: { connections: unknown[] } };
      expect(state.auth.connections).toHaveLength(0);
    },
    { timeout: 15000 },
  );
});

describe('auth login — server selection', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'prompts for server and logs in to SonarQube Cloud EU',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .start();

      const session = harness.runInteractive('auth login', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
        browserToken: 'my-token',
      });
      await session.accept('Where would you like to connect?');
      await session.accept('Which SonarQube Cloud region?');
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Authentication successful');
      const state = harness.stateJsonFile.asJson() as {
        auth: { connections: Array<{ region: string }> };
      };
      expect(state.auth.connections[0].region).toBe('eu');
    },
    { timeout: 15000 },
  );

  it(
    'prompts for server and logs in to SonarQube Cloud US',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'us-org', name: 'US Org' }])
        .start();

      const session = harness.runInteractive('auth login', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_US_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_US_API_URL: server.baseUrl(),
        },
        browserToken: 'my-token',
      });
      await session.accept('Where would you like to connect?');
      await session.waitText('Which SonarQube Cloud region?');
      session.keyDown();
      session.keyEnter();
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Authentication successful');
      const state = harness.stateJsonFile.asJson() as {
        auth: { connections: Array<{ region: string }> };
      };
      expect(state.auth.connections[0].region).toBe('us');
    },
    { timeout: 15000 },
  );

  it(
    'prompts for server and logs in to SonarQube Cloud AU',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'au-org', name: 'AU Org' }])
        .start();

      const session = harness.runInteractive('auth login', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_AU_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_AU_API_URL: server.baseUrl(),
        },
        browserToken: 'my-token',
      });
      await session.accept('Where would you like to connect?');
      await session.waitText('AU (sonarqube.au)');
      session.keyDown();
      session.keyDown();
      session.keyEnter();
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Authentication successful');
      const state = harness.stateJsonFile.asJson() as {
        auth: { connections: Array<{ region: string; orgKey: string }> };
      };
      expect(state.auth.connections[0].region).toBe('au');
      expect(state.auth.connections[0].orgKey).toBe('au-org');
    },
    { timeout: 15000 },
  );

  it(
    'prompts for server, region, and org when all are unspecified',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([
          { key: 'my-org', name: 'My Org' },
          { key: 'my-org-2', name: 'My Org 2' },
        ])
        .start();

      const session = harness.runInteractive('auth login', {
        extraEnv: {
          SONARQUBE_CLI_MOCK_TTY: '1',
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
        browserToken: 'my-token',
      });
      await session.accept('Where would you like to connect?');
      await session.accept('Which SonarQube Cloud region?');
      await session.waitText('Select an organization');
      session.keyDown();
      session.keyEnter();
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        `Authentication successful for: ${server.baseUrl()} (my-org-2)`,
      );
    },
    { timeout: 15000 },
  );

  it(
    'prompts for server and logs in to a self-hosted SonarQube Server',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();

      const session = harness.runInteractive('auth login', {
        browserToken: 'my-token',
      });
      await session.waitText('Where would you like to connect?');
      session.keyDown();
      session.keyEnter();
      await session.waitText('Enter server URL');
      session.write(`${server.baseUrl()}`);
      session.keyEnter();
      await acceptServerTrust(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Authentication successful');
      const state = harness.stateJsonFile.asJson() as {
        auth: { connections: Array<{ serverUrl: string; type: string }> };
      };
      expect(state.auth.connections[0].serverUrl).toBe(server.baseUrl());
      expect(state.auth.connections[0].type).toBe('on-premise');
    },
    { timeout: 15000 },
  );

  it(
    'ignores --org on a SonarQube Server connection, which has no organizations',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      const login = `auth login --server ${server.baseUrl()} --org some-org`;

      const first = await confirmTrust(harness, login, {
        browserToken: 'my-token',
      });
      const second = await confirmTrust(harness, login, {
        browserToken: 'my-token',
      });

      expect(first.exitCode).toBe(0);
      expect(second.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as {
        auth: { connections: Array<{ type: string; orgKey?: string }> };
      };
      expect(state.auth.connections[0].type).toBe('on-premise');
      expect(state.auth.connections[0].orgKey).toBeUndefined();
      expect(second.stdout).toContain('Already authenticated on');
    },
    { timeout: 15000 },
  );

  it(
    'retries when self-hosted URL is blank and succeeds on valid input',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();

      const session = harness.runInteractive('auth login', {
        browserToken: 'my-token',
      });
      await session.waitText('Where would you like to connect?');
      session.keyDown();
      session.keyEnter();
      await session.accept('Enter server URL');
      await session.waitText('Please enter a valid URL');
      session.write(`${server.baseUrl()}`);
      session.keyEnter();
      await acceptServerTrust(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        'Please enter a valid URL (for example https://sonarqube.mycompany.com/sonarqube).',
      );
      expect(result.stdout).toContain('Authentication successful');
    },
    { timeout: 15000 },
  );

  it(
    'retries when self-hosted URL is invalid and succeeds on valid input',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();

      const session = harness.runInteractive('auth login', {
        browserToken: 'my-token',
      });
      await session.waitText('Where would you like to connect?');
      session.keyDown();
      session.keyEnter();
      await session.waitText('Enter server URL');
      session.write('not-a-url');
      session.keyEnter();
      await session.waitText('Please enter a valid URL');
      session.write(`${server.baseUrl()}`);
      session.keyEnter();
      await acceptServerTrust(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        'Please enter a valid URL (for example https://sonarqube.mycompany.com/sonarqube).',
      );
      expect(result.stdout).toContain('Authentication successful');
    },
    { timeout: 15000 },
  );

  it(
    'shows the error message for each invalid URL attempt before succeeding',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();

      const session = harness.runInteractive('auth login', {
        browserToken: 'my-token',
      });
      await session.waitText('Where would you like to connect?');
      session.keyDown();
      session.keyEnter();
      await session.waitText('Enter server URL');
      session.write('bad-url-1');
      session.keyEnter();
      await session.waitText('Please enter a valid URL');
      session.write('bad-url-2');
      session.keyEnter();
      await session.waitText('Please enter a valid URL');
      session.write('bad-url-3');
      session.keyEnter();
      await session.waitText('Please enter a valid URL');
      session.write(`${server.baseUrl()}`);
      session.keyEnter();
      await acceptServerTrust(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      const errorMsg =
        'Please enter a valid URL (for example https://sonarqube.mycompany.com/sonarqube).';
      const occurrences = result.stdout.split(errorMsg).length - 1;
      expect(occurrences).toBe(3);
      expect(result.stdout).toContain('Authentication successful');
    },
    { timeout: 15000 },
  );

  it(
    'exits with error when user cancels the server selection prompt',
    async () => {
      const session = harness.runInteractive('auth login');
      await session.waitText('Where would you like to connect?');
      session.keyCtrlC();
      const result = await session.waitFinish();

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('Server selection cancelled');
    },
    { timeout: 15000 },
  );

  it(
    'shows the server-specific trust confirmation for interactive SonarQube Server entry',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();

      const session = harness.runInteractive('auth login', {
        browserToken: 'my-token',
      });
      await session.waitText('Where would you like to connect?');
      session.keyDown();
      session.keyEnter();
      await session.waitText('Enter server URL');
      session.write(`${server.baseUrl()}`);
      session.keyEnter();
      await acceptServerTrust(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('Only connect to servers you trust');
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()}?`);
    },
    { timeout: 15000 },
  );

  it(
    'exits with error when user declines the server-specific trust confirmation for interactive SonarQube Server entry',
    async () => {
      const server = await harness.newFakeServer().start();

      const session = harness.runInteractive('auth login');
      await session.waitText('Where would you like to connect?');
      session.keyDown();
      session.keyEnter();
      await session.waitText('Enter server URL');
      session.write(`${server.baseUrl()}`);
      session.keyEnter();
      await session.decline('Connect to:');
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('Only connect to servers you trust');
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()}?`);
      expect(result.stderr).toContain('Login cancelled');
    },
    { timeout: 15000 },
  );

  it(
    'shows trust warning when server is discovered from sonar-project.properties',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      harness.cwd.writeFile('sonar-project.properties', `sonar.host.url=${server.baseUrl()}\n`);

      const result = await confirmTrust(harness, 'auth login', {
        browserToken: 'my-token',
      });

      const propertiesFile = join(harness.cwd.path, 'sonar-project.properties');
      expect(result.exitCode).toBe(0);
      expectVisibleLine(result.stderr, '⚠️  Only connect to servers you trust.');
      expectVisibleLine(
        result.stdout,
        `Found sonar-project.properties (${propertiesFile}): server=${server.baseUrl()}`,
      );
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()} from ${propertiesFile}?`);
      expect(stripControlSequences(result.stdout)).not.toContain('shared project config');
    },
    { timeout: 15000 },
  );

  it(
    'cancels login when the server discovered from sonar-project.properties keeps the trust default',
    async () => {
      const server = await harness.newFakeServer().start();
      harness.cwd.writeFile('sonar-project.properties', `sonar.host.url=${server.baseUrl()}\n`);

      const session = harness.runInteractive('auth login');
      await session.waitText('Connect to:');
      session.keyEnter();
      const result = await session.waitFinish();

      const propertiesFile = join(harness.cwd.path, 'sonar-project.properties');
      expect(result.exitCode).toBe(1);
      expectVisibleLine(result.stderr, '⚠️  Only connect to servers you trust.');
      expectVisibleLine(
        result.stdout,
        `Found sonar-project.properties (${propertiesFile}): server=${server.baseUrl()}`,
      );
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()} from ${propertiesFile}?`);
      expectVisibleLine(result.stderr, '❌ Login cancelled');
    },
    { timeout: 15000 },
  );

  it(
    'exits with error when user declines trust for server discovered from sonar-project.properties',
    async () => {
      const server = await harness.newFakeServer().start();
      harness.cwd.writeFile('sonar-project.properties', `sonar.host.url=${server.baseUrl()}\n`);

      const result = await declineTrust(harness, 'auth login');

      const propertiesFile = join(harness.cwd.path, 'sonar-project.properties');
      expect(result.exitCode).toBe(1);
      expectVisibleLine(result.stderr, '⚠️  Only connect to servers you trust.');
      expectVisibleLine(
        result.stdout,
        `Found sonar-project.properties (${propertiesFile}): server=${server.baseUrl()}`,
      );
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()} from ${propertiesFile}?`);
      expectVisibleLine(result.stderr, '❌ Login cancelled');
    },
    { timeout: 15000 },
  );

  it(
    'shows trust warning when server is discovered from .sonarlint/connectedMode.json',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      harness.cwd.writeFile(
        '.sonarlint/connectedMode.json',
        JSON.stringify({ sonarQubeUri: server.baseUrl(), projectKey: 'my-project' }),
      );

      const result = await confirmTrust(harness, 'auth login', {
        browserToken: 'my-token',
      });

      const sonarlintFile = join(harness.cwd.path, '.sonarlint', 'connectedMode.json');
      expect(result.exitCode).toBe(0);
      expectVisibleLine(result.stderr, '⚠️  Only connect to servers you trust.');
      expectVisibleLine(
        result.stdout,
        `Found .sonarlint/connectedMode.json (${sonarlintFile}): project=my-project, server=${server.baseUrl()}`,
      );
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()} from ${sonarlintFile}?`);
      expectVisibleLine(result.stdout, `✅ Authentication successful for: ${server.baseUrl()}`);
    },
    { timeout: 15000 },
  );
});

describe('auth login — connection source', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  function cloudEnv(baseUrl: string) {
    return {
      SONARQUBE_CLI_SONARCLOUD_URL: baseUrl,
      SONARQUBE_CLI_SONARCLOUD_API_URL: baseUrl,
    };
  }

  it(
    'names .sonar-config.json in the self-hosted trust prompt',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      const configFile = join(harness.cwd.path, '.sonar-config.json');
      harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          project: { projectKey: 'sample', path: '.', serverUrl: server.baseUrl() },
        }),
      );

      const result = await confirmTrust(harness, 'auth login', { browserToken: 'my-token' });

      expect(result.exitCode).toBe(0);
      expectVisibleLine(result.stderr, '⚠️  Only connect to servers you trust.');
      expectVisibleLine(
        result.stdout,
        `Found .sonar-config.json (${configFile}): project=sample, server=${server.baseUrl()}`,
      );
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()} from ${configFile}?`);
      expectVisibleLine(result.stdout, `✅ Authentication successful for: ${server.baseUrl()}`);
      expect(stripControlSequences(result.stdout)).not.toContain('shared project config');
    },
    { timeout: 15000 },
  );

  it(
    'names .sonar-config.json for a Cloud organization and skips the trust prompt',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .start();
      const configFile = join(harness.cwd.path, '.sonar-config.json');
      harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          project: {
            projectKey: 'sample',
            path: '.',
            serverUrl: server.baseUrl(),
            organization: 'my-org',
          },
        }),
      );

      const result = await harness.run('auth login', {
        extraEnv: cloudEnv(server.baseUrl()),
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expectVisibleLine(
        result.stdout,
        `Found .sonar-config.json (${configFile}): project=sample, server=${server.baseUrl()}, org=my-org`,
      );
      expectVisibleLine(result.stdout, `Using organization from ${configFile}: my-org`);
      expectVisibleLine(
        result.stdout,
        `✅ Authentication successful for: ${server.baseUrl()} (my-org)`,
      );
      expect(stripControlSequences(result.stdout + result.stderr)).not.toContain('Connect to:');
      expect(stripControlSequences(result.stdout + result.stderr)).not.toContain(
        'shared project config',
      );
    },
    { timeout: 15000 },
  );

  it(
    'does not attribute an explicit --server to a project file',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      const propertiesFile = join(harness.cwd.path, 'sonar-project.properties');
      harness.cwd.writeFile(
        'sonar-project.properties',
        'sonar.host.url=https://from-file.example.test\nsonar.projectKey=from-file\n',
      );

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()}?`);
      expect(stripControlSequences(result.stdout + result.stderr)).not.toContain(
        `from ${propertiesFile}`,
      );
      expect(stripControlSequences(result.stdout)).not.toContain('Found sonar-project.properties');
      expectVisibleLine(result.stdout, `✅ Authentication successful for: ${server.baseUrl()}`);
    },
    { timeout: 15000 },
  );

  it(
    'names the organization file when --server is explicit',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .start();
      const propertiesFile = join(harness.cwd.path, 'sonar-project.properties');
      harness.cwd.writeFile(
        'sonar-project.properties',
        'sonar.host.url=https://ignored.example.test\nsonar.organization=my-org\nsonar.projectKey=sample\n',
      );

      const result = await harness.run(`auth login --server ${server.baseUrl()}`, {
        extraEnv: cloudEnv(server.baseUrl()),
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expectVisibleLine(result.stdout, `Using organization from ${propertiesFile}: my-org`);
      expectVisibleLine(
        result.stdout,
        `✅ Authentication successful for: ${server.baseUrl()} (my-org)`,
      );
      expect(stripControlSequences(result.stdout)).not.toContain('Found ');
      expect(stripControlSequences(result.stdout + result.stderr)).not.toContain('Connect to:');
    },
    { timeout: 15000 },
  );

  it(
    'names each file when the server and organization come from different files',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .start();
      const propertiesFile = join(harness.cwd.path, 'sonar-project.properties');
      const sonarlintFile = join(harness.cwd.path, '.sonarlint', 'connectedMode.json');
      harness.cwd.writeFile(
        'sonar-project.properties',
        `sonar.host.url=${server.baseUrl()}\nsonar.projectKey=from-props\n`,
      );
      harness.cwd.writeFile(
        '.sonarlint/connectedMode.json',
        JSON.stringify({ sonarCloudOrganization: 'my-org', projectKey: 'from-lint' }),
      );

      const result = await harness.run('auth login', {
        extraEnv: cloudEnv(server.baseUrl()),
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expectVisibleLine(
        result.stdout,
        `Found sonar-project.properties (${propertiesFile}): project=from-props, server=${server.baseUrl()}`,
      );
      expectVisibleLine(
        result.stdout,
        `Found .sonarlint/connectedMode.json (${sonarlintFile}): project=from-lint, server=${server.baseUrl()}, org=my-org`,
      );
      expectVisibleLine(result.stdout, `Using organization from ${sonarlintFile}: my-org`);
      expect(stripControlSequences(result.stdout)).not.toContain(
        `Using organization from ${propertiesFile}`,
      );
      expect(stripControlSequences(result.stdout + result.stderr)).not.toContain('Connect to:');
    },
    { timeout: 15000 },
  );

  it(
    'names the SonarLint file when sonar.organization is empty',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .start();
      const propertiesFile = join(harness.cwd.path, 'sonar-project.properties');
      const sonarlintFile = join(harness.cwd.path, '.sonarlint', 'connectedMode.json');
      harness.cwd.writeFile(
        'sonar-project.properties',
        `sonar.host.url=${server.baseUrl()}\nsonar.organization=\nsonar.projectKey=from-props\n`,
      );
      harness.cwd.writeFile(
        '.sonarlint/connectedMode.json',
        JSON.stringify({ sonarCloudOrganization: 'my-org', projectKey: 'from-lint' }),
      );

      const result = await harness.run('auth login', {
        extraEnv: cloudEnv(server.baseUrl()),
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expectVisibleLine(
        result.stdout,
        `Found sonar-project.properties (${propertiesFile}): project=from-props, server=${server.baseUrl()}, org=`,
      );
      expectVisibleLine(
        result.stdout,
        `Found .sonarlint/connectedMode.json (${sonarlintFile}): project=from-lint, server=${server.baseUrl()}, org=my-org`,
      );
      expectVisibleLine(result.stdout, `Using organization from ${sonarlintFile}: my-org`);
      expect(stripControlSequences(result.stdout)).not.toContain('from project config');
      expect(stripControlSequences(result.stdout)).not.toContain(
        `Using organization from ${propertiesFile}`,
      );
    },
    { timeout: 15000 },
  );

  it.skipIf(IS_WINDOWS)(
    'omits a config path that contains a terminal control character',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      const hostileDir = `evil\u001b[2Kname`;
      harness.cwd.writeFile(
        `${hostileDir}/sonar-project.properties`,
        `sonar.host.url=${server.baseUrl()}\n`,
      );

      const result = await confirmTrust(harness, 'auth login', {
        browserToken: 'my-token',
        cwd: join(harness.cwd.path, hostileDir),
      });

      const output = result.stdout + result.stderr;
      expect(result.exitCode).toBe(0);
      expect(output).not.toContain(`evil\u001b[2Kname`);
      expectVisibleLine(
        result.stdout,
        `Found sonar-project.properties: server=${server.baseUrl()}`,
      );
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()}?`);
    },
    { timeout: 15000 },
  );

  it(
    'names the ancestor .sonar-config.json when login starts in a subdirectory',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      initGitRepo(harness.cwd.path);
      const configFile = join(harness.cwd.path, '.sonar-config.json');
      harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          project: { projectKey: 'sample', path: '.', serverUrl: server.baseUrl() },
        }),
      );
      harness.cwd.writeFile('pkg/.keep', '');

      const result = await confirmTrust(harness, 'auth login', {
        browserToken: 'my-token',
        cwd: join(harness.cwd.path, 'pkg'),
      });

      expect(result.exitCode).toBe(0);
      expectVisibleLine(
        result.stdout,
        `Found .sonar-config.json (${configFile}): project=sample, server=${server.baseUrl()}`,
      );
      expectQuestion(result.stdout, `Connect to: ${server.baseUrl()} from ${configFile}?`);
      expect(stripControlSequences(result.stdout)).not.toContain(
        join(harness.cwd.path, 'pkg', '.sonar-config.json'),
      );
    },
    { timeout: 15000 },
  );
});

describe('auth logout', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'removes token from keychain and connection from state when logout succeeds',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('logout-token').start();

      harness
        .state()
        .withActiveConnection(server.baseUrl())
        .withTokenName('cli-logout-token')
        .withKeychainToken(server.baseUrl(), 'logout-token');

      const result = await harness.run(`auth logout`);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`Logged out from: ${server.baseUrl()}`);

      const revokeRequest = server
        .getRecordedRequests()
        .find((request) => request.path === '/api/user_tokens/revoke');
      expect(revokeRequest?.method).toBe('POST');
      expect(revokeRequest?.body).toBe('name=cli-logout-token');

      const account = generateKeychainAccount(server.baseUrl());
      expect(readKeychainToken(harness.keychainJsonFile, account)).toBeUndefined();
      const authState = harness.stateJsonFile.asJson().auth as {
        connections: unknown[];
        activeConnectionId: string | undefined;
        isAuthenticated: boolean;
      };
      expect(authState.connections).toHaveLength(0);
      expect(authState.activeConnectionId).toBeUndefined();
      expect(authState.isAuthenticated).toBe(false);
    },
    { timeout: 15000 },
  );

  it(
    'clears state when a connection exists but the keychain has no token',
    async () => {
      const server = await harness.newFakeServer().start();
      harness.state().withActiveConnection(server.baseUrl());

      const result = await harness.run(`auth logout`);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(
        'The server-side token name is unknown for this connection, so the token could not be revoked automatically. Revoke it manually on the server if needed.',
      );
      expect(result.stdout).toContain(`Logged out from: ${server.baseUrl()}`);
      const authState = harness.stateJsonFile.asJson().auth as {
        connections: unknown[];
        activeConnectionId: string | undefined;
        isAuthenticated: boolean;
      };
      expect(authState.connections).toHaveLength(0);
      expect(authState.activeConnectionId).toBeUndefined();
      expect(authState.isAuthenticated).toBe(false);
    },
    { timeout: 15000 },
  );

  it(
    'warns and skips revocation when tokenName is known but the keychain has no token',
    async () => {
      const server = await harness.newFakeServer().start();
      harness.state().withActiveConnection(server.baseUrl()).withTokenName('cli-browser-token');

      const result = await harness.run(`auth logout`);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(
        'Could not retrieve the local token from the keychain, so the server-side token "cli-browser-token" could not be revoked automatically. Revoke it manually on the server if needed.',
      );
      // No revoke call should have been issued: we have no token to authenticate it.
      const revokeRequest = server
        .getRecordedRequests()
        .find((request) => request.path === '/api/user_tokens/revoke');
      expect(revokeRequest).toBeUndefined();
      expect(result.stdout).toContain(`Logged out from: ${server.baseUrl()}`);
      expect(harness.stateJsonFile.asJson().auth.activeConnectionId).toBeUndefined();
      expect(harness.stateJsonFile.asJson().auth.isAuthenticated).toBe(false);
    },
    { timeout: 15000 },
  );

  it(
    'warns and still completes local cleanup when token revocation fails',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('logout-token')
        .withTokenRevocationFailure(500, 'revocation boom')
        .start();

      harness
        .state()
        .withActiveConnection(server.baseUrl())
        .withTokenName('cli-logout-token')
        .withKeychainToken(server.baseUrl(), 'logout-token');

      const result = await harness.run('auth logout');

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(
        'Failed to revoke the server-side token "cli-logout-token": SonarQube API error: 500 Internal Server Error - revocation boom. Continuing with local logout.',
      );
      expect(result.stdout).toContain(`Logged out from: ${server.baseUrl()}`);

      const account = generateKeychainAccount(server.baseUrl());
      expect(readKeychainToken(harness.keychainJsonFile, account)).toBeUndefined();
      expect(harness.stateJsonFile.asJson().auth.activeConnectionId).toBeUndefined();
      expect(harness.stateJsonFile.asJson().auth.isAuthenticated).toBe(false);
    },
    { timeout: 15000 },
  );

  it(
    'reports already logged out when there is no saved connection',
    async () => {
      const result = await harness.run(`auth logout`);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('You are already logged out.');
    },
    { timeout: 15000 },
  );
});

const HTTP_503_SERVICE_UNAVAILABLE = 503;

describe('auth login — auth URL', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'uses /auth endpoint for SQS >= 2026.2',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withVersion('2026.2')
        .start();

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('/auth?product=cli&port=');
      expect(result.stdout).not.toContain('/sonarlint/auth');
    },
    { timeout: 15000 },
  );

  it.each([
    ['26.2', '/sonarlint/auth?ideName=sonarqube-cli&port='],
    ['26.3', '/sonarlint/auth?ideName=sonarqube-cli&port='],
    ['26.4', '/auth?product=cli&port='],
  ])(
    'uses the available sign-in page for Community Build %s',
    async (version, path) => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withVersion(version)
        .start();

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(path);
    },
    { timeout: 15000 },
  );

  it(
    'uses legacy /sonarlint/auth endpoint for SQS < 2026.2',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withVersion('2026.1')
        .start();

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('/sonarlint/auth?ideName=sonarqube-cli&port=');
    },
    { timeout: 15000 },
  );

  it(
    'uses legacy /sonarlint/auth endpoint for SQS Community < 26.4',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withVersion('26.1')
        .start();

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('/sonarlint/auth?ideName=sonarqube-cli&port=');
    },
    { timeout: 15000 },
  );

  it(
    'falls back to legacy /sonarlint/auth endpoint when /api/system/status returns 503',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('my-token')
        .withSystemStatusCode(HTTP_503_SERVICE_UNAVAILABLE)
        .start();

      const result = await confirmTrust(harness, `auth login --server ${server.baseUrl()}`, {
        browserToken: 'my-token',
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('/sonarlint/auth?ideName=sonarqube-cli&port=');
    },
    { timeout: 15000 },
  );
});

describe('auth status', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it.skipIf(IS_WINDOWS)(
    'shows the complete connection mismatch explanation in a real terminal',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('status-token').start();
      harness
        .state()
        .withActiveConnection(server.baseUrl())
        .withKeychainToken(server.baseUrl(), 'status-token');
      harness.cwd.writeFile(
        'sonar-project.properties',
        'sonar.projectKey=example\nsonar.organization=sonarsource\nsonar.host.url=https://sonarcloud.io\n',
      );

      const result = await harness.runWithRealTty('auth status');
      const plain = Bun.stripANSI(result.stdout);
      const warning = plain.slice(plain.indexOf('! This project expects'));
      const text = warning.replace(/[│┌┐└┘─]/g, ' ').replace(/\s+/g, ' ');
      expect(result.exitCode).toBe(0);
      expect(text).toContain(
        'This project records the connection above, which differs from the one your credentials are for.',
      );
      expect(text).toContain(
        'Commands that resolve credentials per project, such as sonar context, will not use your current credentials here.',
      );
      expect(text).toContain(
        'Either point your credentials at this connection, or re-run sonar integrate from this project to record the one you are authenticated with.',
      );
      expect(warning).not.toContain('...');
      expect(warning).toContain('https://sonarcloud.io');
    },
    { timeout: 15000 },
  );

  it(
    'reports not authenticated when no connection exists in state',
    async () => {
      const result = await harness.run('auth status');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('No saved connection');
      expect(result.stderr).toContain('Authentication check failed.');
      expect(result.stderr).toContain("  → Run 'sonar auth login' to authenticate.");
    },
    { timeout: 15000 },
  );

  it(
    'reports token missing when connection exists but no keychain token',
    async () => {
      const server = await harness.newFakeServer().start();
      harness.state().withActiveConnection(server.baseUrl());
      // No withKeychainToken

      const result = await harness.run('auth status');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('Token missing');
      expect(result.stderr).toContain('Authentication check failed.');
      expect(result.stderr).toContain("  → Run 'sonar auth login' to restore the token.");
    },
    { timeout: 15000 },
  );

  it(
    'moves a token stored under the legacy hostname:org account to the server-only account after an update',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('status-token')
        .withOrganizations([{ key: 'org1', name: 'Org 1' }])
        .start();
      harness
        .state()
        .withCliVersion('0.5.0')
        .withActiveConnection(server.baseUrl(), 'cloud', 'org1')
        .withLegacyKeychainToken(server.baseUrl(), 'status-token', 'org1');

      const result = await harness.run('auth status', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
      });

      expect(result.exitCode).toBe(0);
      expect(readKeychainTokens(harness.keychainJsonFile)).toEqual({
        [generateKeychainAccount(server.baseUrl())]: 'status-token',
      });
    },
    { timeout: 15000 },
  );

  it(
    'reports connected when connection and token are both present',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('status-token').start();

      harness
        .state()
        .withActiveConnection(server.baseUrl())
        .withKeychainToken(server.baseUrl(), 'status-token');

      const result = await harness.run('auth status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        `[✓ Connected]\nServer  ${server.baseUrl()}\nSource  OS Keychain`,
      );
    },
    { timeout: 15000 },
  );

  it(
    'reports a configured organization that the token cannot access',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('status-token')
        .withVisibleOrganizations([{ key: 'my-org', name: 'My Org' }])
        .start();
      harness.state().withAuth(server.baseUrl(), 'status-token', 'my-org');

      const result = await harness.run('auth status', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
      });

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(
        "Connected, but organization 'my-org' is not accessible with this token",
      );
      expect(result.stdout).toContain('This token resolves no membership for that organization.');
      expect(result.stdout).toContain('Ask an organization administrator to add your account');
      expect(result.stdout).toContain('check which account');
      expect(result.stdout).toContain('the token was created with.');
      expect(result.stdout).not.toContain('created before you joined');
      expect(result.stdout).not.toContain('stays invalid');
      expect(result.stdout).not.toMatch(/regenerat/i);
      expect(result.stderr).not.toMatch(/regenerat/i);
    },
    { timeout: 15000 },
  );

  it(
    'reports connected when SQS credentials are set via environment variables',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('env-token').start();

      const result = await harness.run('auth status', {
        extraEnv: {
          [ENV_TOKEN]: 'env-token',
          [ENV_SERVER]: server.baseUrl(),
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        `[✓ Connected]\nServer  ${server.baseUrl()}\nSource  env vars:  ${ENV_TOKEN}, ${ENV_SERVER}`,
      );
    },
    { timeout: 15000 },
  );

  it(
    'reports connected when SQC credentials are set via environment variables',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('env-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .start();

      const result = await harness.run('auth status', {
        extraEnv: {
          [ENV_TOKEN]: 'env-token',
          [ENV_ORG]: 'my-org',
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        `[✓ Connected]\nServer  ${server.baseUrl()}\nOrg     my-org\nSource  env vars:  ${ENV_TOKEN}, ${ENV_ORG}`,
      );
    },
    { timeout: 15000 },
  );

  it(
    'reports connected when SQC US credentials are set via environment variables',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('env-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .start();

      const result = await harness.run('auth status', {
        extraEnv: {
          [ENV_TOKEN]: 'env-token',
          [ENV_ORG]: 'my-org',
          [ENV_SERVER]: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_US_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_US_API_URL: server.baseUrl(),
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        `[✓ Connected]\nServer  ${server.baseUrl()}\nOrg     my-org\nSource  env vars:  ${ENV_TOKEN}, ${ENV_ORG}, ${ENV_SERVER}`,
      );
    },
    { timeout: 15000 },
  );

  it(
    'reports token invalid when server rejects the token',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('valid-token').start();

      harness
        .state()
        .withActiveConnection(server.baseUrl())
        .withKeychainToken(server.baseUrl(), 'wrong-token');

      const result = await harness.run('auth status');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('Token invalid');
      expect(result.stderr).toContain('Authentication check failed.');
      expect(result.stderr).toContain("  → Run 'sonar auth login' to reauthenticate.");
    },
    { timeout: 15000 },
  );

  it.each(['server', 'cloud'] as const)(
    'reports token invalid when %s rejects the token set via environment variables',
    async (connectionType) => {
      const server = await harness.newFakeServer().withAuthToken('valid-token').start();
      const connectionEnv: Record<string, string> =
        connectionType === 'server'
          ? { [ENV_SERVER]: server.baseUrl() }
          : {
              [ENV_ORG]: 'my-org',
              SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
              SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
            };

      const result = await harness.run('auth status', {
        extraEnv: { [ENV_TOKEN]: 'wrong-token', ...connectionEnv },
      });

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('Token invalid');
      expect(result.stderr).toContain('Authentication check failed.');
      expect(result.stderr).toContain(`  → Set ${ENV_TOKEN} to a valid token.`);
    },
    { timeout: 15000 },
  );

  it(
    'reports cannot reach server when the server set via environment variables is not running',
    async () => {
      const server = await harness.newFakeServer().start();
      const baseUrl = server.baseUrl();
      await server.stop();

      const result = await harness.run('auth status', {
        extraEnv: { [ENV_TOKEN]: 'env-token', [ENV_SERVER]: baseUrl },
      });

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('Cannot reach server');
      expect(result.stderr).toContain('Connection check failed');
    },
    { timeout: 15000 },
  );

  it(
    'reports cannot reach server when server is not running',
    async () => {
      const server = await harness.newFakeServer().start();
      const baseUrl = server.baseUrl();
      await server.stop();

      harness.state().withActiveConnection(baseUrl).withKeychainToken(baseUrl, 'any-token');

      const result = await harness.run('auth status');

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('Cannot reach server');
      expect(result.stderr).toContain('Connection check failed');
      expect(result.stderr).toContain(
        '  → Check the server URL and network connectivity, then retry.',
      );
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 1 for an invalid --format value',
    async () => {
      const result = await harness.run('auth status --format xml');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain(
        "option '--format <format>' argument 'xml' is invalid",
      );
    },
    { timeout: 15000 },
  );

  it(
    'prints a JSON payload when connected and --format json is passed',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('status-token').start();

      harness
        .state()
        .withActiveConnection(server.baseUrl())
        .withKeychainToken(server.baseUrl(), 'status-token');

      const result = await harness.run('auth status --format json');

      expect(result.exitCode).toBe(0);
      // No spinner, no decorative output on either stream — just the JSON payload.
      expect(result.stderr).toBe('');
      const parsed = JSON.parse(result.stdout);
      expect(parsed).toEqual({
        status: 'connected',
        server: server.baseUrl(),
        source: 'OS Keychain',
      });
    },
    { timeout: 15000 },
  );

  it(
    'prints a not_authenticated JSON payload and exits 1 when no connection exists, with no error text on stderr',
    async () => {
      const result = await harness.run('auth status --format json');

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({ status: 'not_authenticated' });
      // JSON mode never falls back to the framework's ❌/💡 error presentation — the
      // JSON payload above is the only signal a caller should need.
      expect(result.stderr).toBe('');
    },
    { timeout: 15000 },
  );

  it(
    'prints a token_invalid JSON payload when the server rejects the token, with no error text on stderr',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('valid-token').start();

      harness
        .state()
        .withActiveConnection(server.baseUrl())
        .withKeychainToken(server.baseUrl(), 'wrong-token');

      const result = await harness.run('auth status --format json');

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({
        status: 'token_invalid',
        server: server.baseUrl(),
      });
      expect(result.stderr).toBe('');
    },
    { timeout: 15000 },
  );

  it(
    'prints an unreachable JSON payload when the server is not running, with no error text on stderr',
    async () => {
      const server = await harness.newFakeServer().start();
      const baseUrl = server.baseUrl();
      await server.stop();

      harness.state().withActiveConnection(baseUrl).withKeychainToken(baseUrl, 'any-token');

      const result = await harness.run('auth status --format json');

      expect(result.exitCode).toBe(1);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.status).toBe('unreachable');
      expect(parsed.server).toBe(baseUrl);
      expect(typeof parsed.message).toBe('string');
      expect(result.stderr).toBe('');
    },
    { timeout: 15000 },
  );

  it(
    'prints a token_missing JSON payload when a connection exists but no keychain token, with no error text on stderr',
    async () => {
      const server = await harness.newFakeServer().start();
      harness.state().withActiveConnection(server.baseUrl());

      const result = await harness.run('auth status --format json');

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({
        status: 'token_missing',
        server: server.baseUrl(),
      });
      expect(result.stderr).toBe('');
    },
    { timeout: 15000 },
  );
});
