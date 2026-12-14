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

// Integration tests for GitLab.com binding on SonarQube Server.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { ENV_IMPORT_PAT_POLL_INTERVAL_MS } from '@/core/config-constants.ts';

import { type FakeSonarQubeServer, TestHarness } from '../../harness';
import { git, initGitRepo } from '../hook/git-test-helpers.ts';

const GITLAB = { id: 'gitlab-id', key: 'my-gitlab', type: 'gitlab', url: 'https://gitlab.com' };
const SLUG = 'group/subgroup/repository';
const MISSING = { status: 400, message: "personal access token for 'my-gitlab' is missing" };
const TIMEOUT = { timeout: 30000 };
const INTERACTIVE_ENV = {
  CI: 'false',
  SONARQUBE_CLI_MOCK_TTY: '1',
  [ENV_IMPORT_PAT_POLL_INTERVAL_MS]: '50',
};

interface BoundProjectPayload {
  projectKey: string;
  devOpsPlatformSettingId: string;
  repositoryIdentifier: string;
}

function creations(server: FakeSonarQubeServer): BoundProjectPayload[] {
  return server
    .getRecordedRequests()
    .filter(
      (request) =>
        request.method === 'POST' && request.path === '/api/v2/dop-translation/bound-projects',
    )
    .map((request) => JSON.parse(request.body ?? '{}') as BoundProjectPayload);
}

function repository(id: number, path: string) {
  const parts = path.split('/');
  const name = parts.at(-1) ?? path;
  return {
    id,
    name,
    slug: name,
    pathName: parts.slice(0, -1).join(' / '),
    pathSlug: parts.slice(0, -1).join('/'),
    url: `https://gitlab.com/${path}`,
  };
}

describe('sonar init: GitLab.com on Server', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
  });

  afterEach(async () => {
    await harness.dispose();
  });

  async function start(
    remote: string,
    slug = SLUG,
    configure: (server: ReturnType<TestHarness['newFakeServer']>) => void = () => {},
  ) {
    git(['remote', 'add', 'origin', remote], harness.cwd.path);
    const builder = harness
      .newFakeServer()
      .withAuthToken('init-token')
      .withDopSettings([GITLAB])
      .withGitlabRepos(GITLAB.key, [
        repository(11, 'other/subgroup/repository'),
        repository(42, slug),
      ]);
    configure(builder);
    const server = await builder.start();
    harness.withAuth(server.baseUrl(), 'init-token');
    return server;
  }

  function expectMapping(server: FakeSonarQubeServer, projectKey: string) {
    const mapping = harness.cwd.file('.sonar-config.json').asText();
    expect(mapping).toContain(projectKey);
    expect(mapping).toContain(server.baseUrl());
    expect(mapping).not.toContain('init-token');
  }

  function expectNoCreation(server: FakeSonarQubeServer) {
    expect(creations(server)).toHaveLength(0);
    expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
  }

  it.each([
    ['https://gitlab.com/group/repository.git', 'group/repository'],
    ['https://gitlab.com/group/subgroup/repository.git', SLUG],
    ['git@gitlab.com:group/subgroup/repository.git', SLUG],
    ['ssh://git@gitlab.com/group/subgroup/repository.git', SLUG],
    ['git@altssh.gitlab.com:group/subgroup/repository.git', SLUG],
    ['ssh://git@altssh.gitlab.com:443/group/subgroup/repository.git', SLUG],
  ])(
    'binds %s through the selected integration and repository ID',
    async (remote, slug) => {
      const server = await start(remote, slug, (builder) =>
        builder.withDopSettings([{ ...GITLAB, id: 'other-id', key: 'other-gitlab' }, GITLAB]),
      );

      const result = await harness.run('init --bind --non-interactive --dop-setting my-gitlab');

      expect(result.exitCode).toBe(0);
      expect(creations(server)).toHaveLength(1);
      expect(creations(server)[0]).toMatchObject({
        devOpsPlatformSettingId: GITLAB.id,
        repositoryIdentifier: '42',
      });
      const [created] = creations(server);
      expectMapping(server, created.projectKey);
      expect(result.stdout).toContain(created.projectKey);
      expect(
        server.getRecordedRequests().some((request) => request.path.includes('organizations')),
      ).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'offers binding and waits for token authorization before creating the project',
    async () => {
      const server = await start('git@gitlab.com:group/subgroup/repository.git', SLUG, (builder) =>
        builder.withPatResponses(GITLAB.key, [MISSING, MISSING, { status: 204 }]),
      );

      const session = harness.runInteractive('init', { extraEnv: INTERACTIVE_ENV });
      await session.waitText('How do you want to set up this repo');
      session.keyEnter();
      await session.accept('Connect your DevOps platform personal access token');
      await session.decline('Set up your coding agents');
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(creations(server)).toHaveLength(1);
      expect(creations(server)[0].repositoryIdentifier).toBe('42');
      expectMapping(server, creations(server)[0].projectKey);
    },
    TIMEOUT,
  );

  it(
    'previews GitLab binding without creating a project or saving a mapping',
    async () => {
      const server = await start('https://gitlab.com/group/subgroup/repository.git');

      const result = await harness.run('init --bind --non-interactive --dry-run');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(SLUG);
      expect(result.stdout).toContain('on SonarQube Server');
      expectNoCreation(server);
    },
    TIMEOUT,
  );

  it(
    'requires token authorization without creating a project in noninteractive mode',
    async () => {
      const server = await start(
        'https://gitlab.com/group/subgroup/repository.git',
        SLUG,
        (builder) => builder.withPatResponse(GITLAB.key, MISSING),
      );

      const result = await harness.run('init --bind --non-interactive');

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("run 'sonar init' again");
      expectNoCreation(server);
    },
    TIMEOUT,
  );

  it(
    'creates nothing when the user declines token authorization',
    async () => {
      const server = await start(
        'https://gitlab.com/group/subgroup/repository.git',
        SLUG,
        (builder) => builder.withPatResponse(GITLAB.key, MISSING),
      );

      const session = harness.runInteractive('init', { extraEnv: INTERACTIVE_ENV });
      await session.waitText('How do you want to set up this repo');
      session.keyEnter();
      await session.decline('Connect your DevOps platform personal access token');
      await session.decline('Set up your coding agents');
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expectNoCreation(server);
    },
    TIMEOUT,
  );
});
