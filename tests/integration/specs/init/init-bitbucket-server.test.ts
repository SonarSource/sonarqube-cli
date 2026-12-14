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
import { git, initGitRepo } from '../hook/git-test-helpers.ts';

const SETTING = {
  id: 'bitbucket-id',
  key: 'my-bitbucket',
  type: 'bitbucketcloud',
  url: 'https://bitbucket.org',
};

describe('sonar init: Bitbucket Cloud on Server', () => {
  let harness: TestHarness;
  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
  });
  afterEach(async () => {
    await harness.dispose();
  });

  it.each([
    'https://bitbucket.org/workspace/repository.git',
    'git@bitbucket.org:workspace/repository.git',
    'git@ssh.bitbucket.org:workspace/repository.git',
    'git@altssh.bitbucket.org:workspace/repository.git',
    'ssh://git@ssh.bitbucket.org/workspace/repository.git',
    'ssh://git@altssh.bitbucket.org:443/workspace/repository.git',
  ])(
    'binds %s through the Server integration',
    async (remote) => {
      git(['remote', 'add', 'origin', remote], harness.cwd.path);
      const server = await harness
        .newFakeServer()
        .withAuthToken('init-token')
        .withDopSettings([SETTING])
        .withBitbucketCloudRepos(SETTING.key, [
          { uuid: '{wrong-uuid}', name: 'repository', workspace: 'other', slug: 'repository' },
          { uuid: '{repo-uuid}', name: 'repository', workspace: 'workspace', slug: 'repository' },
        ])
        .start();
      harness.withAuth(server.baseUrl(), 'init-token');
      const result = await harness.run('init --bind --non-interactive');
      expect(result.exitCode).toBe(0);
      const requests = server
        .getRecordedRequests()
        .filter((r) => r.method === 'POST' && r.path === '/api/v2/dop-translation/bound-projects');
      expect(requests).toHaveLength(1);
      expect(JSON.parse(requests[0].body ?? '{}')).toMatchObject({
        devOpsPlatformSettingId: SETTING.id,
        repositoryIdentifier: 'repository',
      });
      expect(harness.cwd.exists('.sonar-config.json')).toBe(true);
      expect(server.getRecordedRequests().some((r) => r.path.includes('organizations'))).toBe(
        false,
      );
    },
    { timeout: 30000 },
  );

  it(
    'rejects a self-hosted Bitbucket remote without creating a project',
    async () => {
      git(
        ['remote', 'add', 'origin', 'https://bitbucket.example.com/workspace/repository.git'],
        harness.cwd.path,
      );
      const server = await harness
        .newFakeServer()
        .withAuthToken('init-token')
        .withDopSettings([SETTING])
        .start();
      harness.withAuth(server.baseUrl(), 'init-token');
      const result = await harness.run('init --bind --non-interactive');
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('Bitbucket Cloud');
      expect(result.stderr).toContain('--link <key>');
      expect(server.getRecordedRequests().filter((r) => r.method === 'POST')).toHaveLength(0);
      expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
    },
    { timeout: 30000 },
  );
});
