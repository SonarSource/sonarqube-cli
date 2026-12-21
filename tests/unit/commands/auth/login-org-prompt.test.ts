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

// A rejected organization key must not throw away the browser flow the user just completed, so the
// login offers another way in instead of aborting: on a terminal a typo or an empty line asks
// again, and a stale key in the project config falls back to the user's memberships.
//
// Re-prompting is unit-tested because it only happens on a TTY, and the integration harness runs
// non-TTY: piped input has nobody to ask, so there the first rejection still aborts. The config
// fallback asks nothing, so its non-TTY behaviour is covered in the integration spec instead.

// Everything is stubbed with `spyOn`, never `mock.module`: the coverage run
// (`bun test ./tests/unit/`, no `--parallel`) shares one process across files, and a module mock
// has no teardown, so it would leak into every later file.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { authLogin } from '@/commands/auth/login.ts';
import * as organizationCreation from '@/commands/auth/organization.ts';
import * as tokenModule from '@/core/auth/token.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { SONARCLOUD_URL } from '@/core/config-constants.ts';
import * as projectInfo from '@/core/project-discovery/project-info.ts';
import { errAsync, okAsync } from '@/core/result.ts';
import { TransportError } from '@/core/server/errors.ts';
import { OrganizationsClient } from '@/core/server/organizations.ts';
import { UsersClient } from '@/core/server/users.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';
import { createKeychainTestHandle } from '../../core/host/keychain-test-handle.ts';

/** Every prompt the login made, in order. */
function textPrompts(): unknown[][] {
  return fake.calls.filter((call) => call.method === 'textPrompt').map((call) => call.args);
}

let fake: FakeConsole;

describe('authLogin organization prompt', () => {
  let spies: ReturnType<typeof spyOn>[] = [];
  let checkMembershipSpy: ReturnType<typeof spyOn>;
  let discoverOrgSpy: ReturnType<typeof spyOn>;
  let listOrgsSpy: ReturnType<typeof spyOn>;
  let revokeSpy: ReturnType<typeof spyOn>;
  let userHome = '';
  const originalUserHome = process.env.SONAR_USER_HOME;
  const originalIsTTY = process.stdin.isTTY;
  const keychain = createKeychainTestHandle();

  beforeEach(() => {
    fake = new FakeConsole();
    fake.queueResponse('__manual__');
    keychain.setup();
    // A login that succeeds persists a connection; without this it would land in the real
    // ~/.sonar, whose queued events a later genuine `sonar` command would pick up and send.
    userHome = mkdtempSync(join(tmpdir(), 'sonar-login-org-'));
    process.env.SONAR_USER_HOME = userHome;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    checkMembershipSpy = spyOn(OrganizationsClient.prototype, 'checkMembership');
    listOrgsSpy = spyOn(OrganizationsClient.prototype, 'listUserOrganizations').mockReturnValue(
      okAsync({
        organizations: [
          { key: 'first-org', name: 'First Org' },
          { key: 'second-org', name: 'Second Org' },
        ],
        paging: { pageIndex: 1, pageSize: 10, total: 2 },
      }),
    );
    // This repository has its own sonar-project.properties; without these the discovered key
    // would short-circuit the prompt under test.
    discoverOrgSpy = spyOn(projectInfo, 'discoverOrganizationFromConfig').mockResolvedValue(null);
    revokeSpy = spyOn(UsersClient.prototype, 'revokeUserToken').mockReturnValue(okAsync(undefined));
    spies = [
      spyOn(process.stdin, 'pause').mockReturnValue(process.stdin),
      revokeSpy,
      spyOn(tokenModule, 'generateTokenViaBrowser').mockResolvedValue({
        token: 'minted-token',
        tokenName: 'cli-browser-token',
      }),
      spyOn(projectInfo, 'discoverServerFromConfig').mockResolvedValue(null),
      discoverOrgSpy,
      listOrgsSpy,
      checkMembershipSpy,
    ];
  });

  afterEach(() => {
    keychain.teardown();
    if (originalUserHome === undefined) {
      delete process.env.SONAR_USER_HOME;
    } else {
      process.env.SONAR_USER_HOME = originalUserHome;
    }
    rmSync(userHome, { force: true, recursive: true });
    Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    for (const spy of spies) {
      spy.mockRestore();
    }
  });

  it('asks again when the typed organization does not exist', async () => {
    fake.queueResponse('typo-org');
    fake.queueResponse('unreachable-org');
    checkMembershipSpy
      .mockResolvedValueOnce({ status: 'not_member' })
      .mockResolvedValueOnce({ status: 'check_failed', reason: 'connection refused' });

    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
    await expect(
      authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake)),
    ).rejects.toThrow("Could not verify organization 'unreachable-org'");

    expect(textPrompts()).toHaveLength(2);
  });

  it('fails without prompting when a noninteractive account has no memberships', async () => {
    fake.setCanPrompt(false);
    listOrgsSpy.mockReturnValueOnce(
      okAsync({ organizations: [], paging: { pageIndex: 1, pageSize: 10, total: 0 } }),
    );

    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
    await expect(
      authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake)),
    ).rejects.toThrow('You are not a member of any organization.');

    expect(fake.findCall('selectPrompt', 'Select an organization')).toBeUndefined();
    expect(textPrompts()).toHaveLength(0);
    expect(checkMembershipSpy).not.toHaveBeenCalled();
  });

  it('completes the login on the second key and keeps the minted token', async () => {
    fake.queueResponse('typo-org');
    fake.queueResponse('my-org');
    checkMembershipSpy
      .mockResolvedValueOnce({ status: 'not_member' })
      .mockResolvedValueOnce({ status: 'member' });

    await authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake));

    expect(textPrompts()).toHaveLength(2);
    // The whole point of asking again: the browser flow the user just went through is not wasted.
    expect(revokeSpy).not.toHaveBeenCalled();
    expect(fake.findCall('success', 'Authentication successful')).toBeDefined();
  });

  it('gives up after a bounded number of unusable answers', async () => {
    // The mocked prompt answers with an empty string once its queue is drained, so an unbounded
    // loop would spin here until the test timed out instead of reporting a failure.
    checkMembershipSpy.mockResolvedValue({ status: 'not_member' });

    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
    await expect(
      authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake)),
    ).rejects.toThrow('Organization key is required.');

    expect(textPrompts()).toHaveLength(5);
  });

  it('asks again when the answer is empty', async () => {
    fake.queueResponse('');
    fake.queueResponse('unreachable-org');
    checkMembershipSpy.mockResolvedValue({ status: 'check_failed', reason: 'connection refused' });

    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
    await expect(
      authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake)),
    ).rejects.toThrow("Could not verify organization 'unreachable-org'");

    expect(textPrompts()).toHaveLength(2);
    expect(fake.findCall('warn', 'Organization key is required.')).toBeDefined();
  });

  it('falls back to the organization list when the project config key does not exist', async () => {
    discoverOrgSpy.mockResolvedValue({ value: 'stale-org' });
    fake.queueResponse('unreachable-org');
    checkMembershipSpy
      .mockResolvedValueOnce({ status: 'not_member' })
      .mockResolvedValueOnce({ status: 'check_failed', reason: 'connection refused' });

    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
    await expect(
      authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake)),
    ).rejects.toThrow("Could not verify organization 'unreachable-org'");

    expect(fake.findCall('warn', "'stale-org' from project config")).toBeDefined();
    expect(listOrgsSpy).toHaveBeenCalled();
    expect(textPrompts()).toHaveLength(1);
  });

  it('aborts when the project config key could not be looked up', async () => {
    discoverOrgSpy.mockResolvedValue({ value: 'stale-org' });
    checkMembershipSpy.mockResolvedValue({ status: 'check_failed', reason: 'connection refused' });

    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
    await expect(
      authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake)),
    ).rejects.toThrow("Could not verify organization 'stale-org'");

    expect(listOrgsSpy).not.toHaveBeenCalled();
    expect(textPrompts()).toHaveLength(0);
  });

  it('aborts on the first rejection when stdin is not a terminal', async () => {
    // The terminal goes away right after the picker answers, so only the manual-entry loop sees it.
    const answerPicker = fake.selectPrompt.bind(fake);
    spyOn(fake, 'selectPrompt').mockImplementation(async (...args) => {
      const answer = await answerPicker(...args);
      fake.setCanPrompt(false);
      return answer;
    });
    fake.queueResponse('typo-org');
    checkMembershipSpy.mockResolvedValue({ status: 'not_member' });

    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
    await expect(
      authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake)),
    ).rejects.toThrow("You are not a member of organization 'typo-org'.");

    expect(textPrompts()).toHaveLength(1);
  });

  describe('organization creation', () => {
    let createSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      fake = new FakeConsole();
      createSpy = spyOn(organizationCreation, 'createFreeOrganization').mockResolvedValue(
        'new-org',
      );
      spies.push(createSpy);
    });

    function shownLists(selectSpy: ReturnType<typeof spyOn>): unknown[][] {
      const calls = selectSpy.mock.calls as [string, { value: unknown }[]][];
      return calls.map(([, options]) => options.map((option) => option.value));
    }

    it('offers creation with multiple memberships and saves the created organization', async () => {
      const selectSpy = spyOn(fake, 'selectPrompt');
      fake.queueResponse('__create__');
      await authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake));
      expect(shownLists(selectSpy)).toEqual([
        ['first-org', 'second-org', '__manual__', '__create__'],
      ]);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).not.toHaveBeenCalled();
      expect(fake.findCall('success', 'new-org')).toBeDefined();
    });

    it.each([true, false])(
      'automatically selects one membership with canPrompt=%s',
      async (canPrompt) => {
        fake.setCanPrompt(canPrompt);
        listOrgsSpy.mockReturnValueOnce(
          okAsync({
            organizations: [{ key: 'only-org', name: 'Only Org' }],
            paging: { pageIndex: 1, pageSize: 10, total: 1 },
          }),
        );
        await authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake));
        expect(fake.findCall('selectPrompt', 'Select an organization')).toBeUndefined();
        expect(fake.findCall('print', 'Using organization (only member): only-org')).toBeDefined();
        expect(createSpy).not.toHaveBeenCalled();
      },
    );

    it('falls back without creation when the account cannot create organizations', async () => {
      createSpy.mockRejectedValue(
        new organizationCreation.OrganizationCreationUnavailableError(new Error('forbidden')),
      );
      const selectSpy = spyOn(fake, 'selectPrompt');
      fake.queueResponse('__create__');
      fake.queueResponse('second-org');
      await authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake));
      expect(shownLists(selectSpy)).toEqual([
        ['first-org', 'second-org', '__manual__', '__create__'],
        ['first-org', 'second-org', '__manual__'],
      ]);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).not.toHaveBeenCalled();
      expect(fake.findCall('success', 'second-org')).toBeDefined();
    });

    it('revokes a minted token when creation fails', async () => {
      createSpy.mockRejectedValue(new CommandFailedError('creation failed'));
      fake.queueResponse('__create__');
      // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
      await expect(
        authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake)),
      ).rejects.toThrow('creation failed');
      expect(revokeSpy).toHaveBeenCalledTimes(1);
    });

    it('never creates for an explicit nonmember organization', async () => {
      checkMembershipSpy.mockResolvedValue({ status: 'not_member' });
      // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
      await expect(
        authLogin({ server: SONARCLOUD_URL, org: 'typo' }, new CommandInvocationContext(fake)),
      ).rejects.toThrow("You are not a member of organization 'typo'.");
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('never creates when membership discovery fails', async () => {
      listOrgsSpy.mockReturnValueOnce(errAsync(new TransportError('connection refused')));
      // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
      await expect(
        authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake)),
      ).rejects.toThrow('Could not list your organizations');
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('requires an explicit organization when multiple memberships cannot be prompted', async () => {
      fake.setCanPrompt(false);
      // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
      await expect(
        authLogin({ server: SONARCLOUD_URL }, new CommandInvocationContext(fake)),
      ).rejects.toThrow('Cannot ask which organization to use without a terminal.');
      expect(fake.findCall('selectPrompt', 'Select an organization')).toBeUndefined();
      expect(createSpy).not.toHaveBeenCalled();
    });
  });

  it('rejects a multiline server discovered from project configuration before token generation', async () => {
    spyOn(projectInfo, 'discoverServerFromConfig').mockResolvedValue({
      value: 'https://example.org\nhttps://other.example',
    });

    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun expect().rejects is awaitable at runtime; typings omit Thenable
    await expect(authLogin({}, new CommandInvocationContext(fake))).rejects.toMatchObject({
      message:
        'The SonarQube server URL must be an absolute HTTP(S) URL with a host and no control characters or embedded credentials.',
      remediationHint: 'Fix serverUrl in .sonar-config.json or pass --server <url>.',
    });

    expect(tokenModule.generateTokenViaBrowser).not.toHaveBeenCalled();
  });
});
