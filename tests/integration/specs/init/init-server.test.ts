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

// Integration tests for bound-project creation on SonarQube Server.

import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { generateProjectProposal } from '@/commands/init/key-proposal.ts';
import {
  ENV_IMPORT_PAT_POLL_INTERVAL_MS,
  ENV_IMPORT_PAT_WAIT_TIMEOUT_MS,
} from '@/core/config-constants.ts';

import { readProjectInitEvents } from '../../../_common/telemetry-helpers.ts';
import { type CliResult, type FakeSonarQubeServer, TestHarness } from '../../harness';
import { git, initGitRepo } from '../hook/git-test-helpers.ts';

const AZURE = {
  id: 'azure-id',
  key: 'my-azure',
  type: 'azure',
  url: 'https://dev.azure.com/example',
};
const OTHER = { ...AZURE, id: 'other-id', key: 'other-azure' };
const MISSING = { status: 400, message: "personal access token for 'my-azure' is missing" };
const TIMEOUT = { timeout: 30000 };

function combined(result: CliResult): string {
  return result.stdout + result.stderr;
}
const ENV = {
  CI: 'false',
  SONARQUBE_CLI_MOCK_TTY: '1',
  [ENV_IMPORT_PAT_POLL_INTERVAL_MS]: '50',
  [ENV_IMPORT_PAT_WAIT_TIMEOUT_MS]: '10000',
};

describe('sonar init: Server binding', () => {
  let harness: TestHarness;
  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    git(
      ['remote', 'add', 'origin', 'https://dev.azure.com/example/project/_git/repository'],
      harness.cwd.path,
    );
  });
  afterEach(async () => {
    await harness.dispose();
  });

  async function start(
    configure: (s: ReturnType<TestHarness['newFakeServer']>) => void = () => {},
  ) {
    const builder = harness
      .newFakeServer()
      .withAuthToken('init-token')
      .withOrgsLookupError(503)
      .withOrganizationsSearchError(503)
      .withOrganizationBindingsError(503)
      .withDopSettings([AZURE])
      .withAzureRepos(AZURE.key, [{ name: 'repository', projectName: 'project' }]);
    configure(builder);
    const server = await builder.start();
    harness.withAuth(server.baseUrl(), 'init-token');
    return server;
  }
  function creations(server: FakeSonarQubeServer) {
    return server
      .getRecordedRequests()
      .filter((r) => r.method === 'POST' && r.path === '/api/v2/dop-translation/bound-projects');
  }
  function expectNoCloudOrganizationRequests(server: FakeSonarQubeServer) {
    const cloudEndpoints = [
      '/api/organizations/search',
      '/organizations/organizations',
      '/dop-translation/organization-bindings',
    ];
    expect(
      server.getRecordedRequests().filter(({ path }) => cloudEndpoints.includes(path)),
    ).toEqual([]);
  }

  function expectNoCreation(server: FakeSonarQubeServer) {
    expect(creations(server)).toHaveLength(0);
    expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
  }

  it.each(['init --bind --non-interactive', 'init --non-interactive'])(
    'creates a bound project without Cloud organization APIs or tokens: %s',
    async (command) => {
      const server = await start();
      const result = await harness.run(command);
      expect(result.exitCode).toBe(0);
      expect(creations(server)).toHaveLength(1);
      expect(JSON.parse(creations(server)[0].body!)).toMatchObject({
        projectKey: 'project_repository',
        devOpsPlatformSettingId: AZURE.id,
        repositoryIdentifier: 'repository',
        projectIdentifier: 'project',
      });
      const mapping = harness.cwd.file('.sonar-config.json').asText();
      expect(mapping).toContain('project_repository');
      expect(mapping).toContain(server.baseUrl());
      expect(mapping).not.toContain('init-token');
      expect(result.stdout).toContain('No analysis results yet');
      expectNoCloudOrganizationRequests(server);
    },
    TIMEOUT,
  );

  it(
    'binds a GitHub remote through the Server backend',
    async () => {
      git(
        ['remote', 'set-url', 'origin', 'git@github.com:example/repository.git'],
        harness.cwd.path,
      );
      const server = await start((s) =>
        s
          .withDopSettings([
            { id: 'gh-id', key: 'my-github', type: 'github', url: 'https://github.com' },
          ])
          .withGithubOrganizations('my-github', [
            {
              key: 'example',
              repos: [
                {
                  id: 1,
                  key: 'example/repository',
                  name: 'repository',
                  url: 'https://github.com/example/repository',
                },
              ],
            },
          ]),
      );
      const result = await harness.run('init --bind --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(creations(server)[0].body!)).toMatchObject({
        projectKey: 'example_repository',
        devOpsPlatformSettingId: 'gh-id',
        repositoryIdentifier: 'example/repository',
      });
      expect(harness.cwd.file('.sonar-config.json').asText()).toContain('example_repository');
      expectNoCloudOrganizationRequests(server);
    },
    TIMEOUT,
  );

  it(
    'surfaces a permission failure instead of falling back',
    async () => {
      const server = await start((s) => s.withDopSettingsError(403));
      const session = harness.runInteractive('init', { extraEnv: ENV });
      await session.waitText('How do you want to set up this repo');
      session.keyEnter();
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Create Projects');
      expectNoCreation(server);
    },
    TIMEOUT,
  );

  it(
    'does not reuse an existing project key whose repository binding differs',
    async () => {
      const server = await start((s) => s.withProject('project_repository'));
      const result = await harness.run('init --bind --non-interactive');
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('project_repository');
      expectNoCreation(server);
    },
    TIMEOUT,
  );

  it(
    'uses init in the Azure repository-listing reconnect hint',
    async () => {
      const server = await start((s) => s.withAzureRepos(AZURE.key, []));
      const result = await harness.run('init --bind --non-interactive');
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("run 'sonar init' again");
      expect(result.stderr).not.toContain('sonar import');
      expectNoCreation(server);
    },
    TIMEOUT,
  );

  it(
    'requires a setting key when several are configured without a terminal',
    async () => {
      const server = await start((s) => s.withDopSettings([OTHER, AZURE]));
      const result = await harness.run('init --bind --non-interactive');
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('--dop-setting <key>');
      expect(result.stderr).toContain('other-azure, my-azure');
      expectNoCreation(server);
    },
    TIMEOUT,
  );

  it(
    'uses the explicit setting key',
    async () => {
      const server = await start((s) => s.withDopSettings([OTHER, AZURE]));
      const result = await harness.run('init --bind --non-interactive --dop-setting my-azure');
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(creations(server)[0].body!)).toMatchObject({
        devOpsPlatformSettingId: AZURE.id,
      });
    },
    TIMEOUT,
  );

  it(
    'lets the user select a setting and offers binding',
    async () => {
      const server = await start((s) => s.withDopSettings([OTHER, AZURE]));
      const session = harness.runInteractive('init', { extraEnv: ENV });
      await session.waitText('How do you want to set up this repo');
      session.keyEnter();
      await session.waitText('Which DevOps platform');
      session.keyDown();
      session.keyEnter();
      await session.decline('Set up your coding agents');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(creations(server)[0].body!)).toMatchObject({
        devOpsPlatformSettingId: AZURE.id,
      });
    },
    TIMEOUT,
  );

  for (const [name, configure, message] of [
    [
      'no integration',
      (s: ReturnType<TestHarness['newFakeServer']>) => s.withDopSettings([]),
      'No DevOps platform integration',
    ],
    [
      'old version',
      (s: ReturnType<TestHarness['newFakeServer']>) => s.withVersion('10.8.1'),
      '2025.1 or later',
    ],
    [
      'missing API',
      (s: ReturnType<TestHarness['newFakeServer']>) => s.withDopSettingsError(404),
      'settings API was not found',
    ],
  ] as const) {
    it(
      `falls back without binding for ${name}`,
      async () => {
        const server = await start(configure);
        const session = harness.runInteractive('init', { extraEnv: ENV });
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.decline('Set up your coding agents');
        const result = await session.waitFinish();
        expect(result.exitCode).toBe(0);
        expect(combined(result)).toContain(message);
        expect(combined(result)).toContain('sonar init --link');
        expectNoCreation(server);
      },
      TIMEOUT,
    );
    it(
      `fails with --bind for ${name}`,
      async () => {
        const server = await start(configure);
        const result = await harness.run('init --bind --non-interactive');
        expect(result.exitCode).toBe(1);
        expect(combined(result)).toContain(message);
        expect(combined(result)).not.toContain('sonar import');
        expectNoCreation(server);
      },
      TIMEOUT,
    );
  }

  it(
    'previews interactive token connection without opening the browser, listing repos, or creating a project',
    async () => {
      const server = await start((s) => s.withPatResponse(AZURE.key, MISSING));
      const result = await harness.run('init --bind --dry-run', { extraEnv: ENV });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Would create a project bound');
      expect(result.stdout).toContain('token would first be connected');
      expect(server.getRecordedRequests().some((r) => r.path.includes('search_azure_repos'))).toBe(
        false,
      );
      expect(server.getRecordedRequests().filter((r) => r.path.endsWith('check_pat'))).toHaveLength(
        1,
      );
      expectNoCreation(server);
    },
    TIMEOUT,
  );

  it(
    'points noninteractive users to the token connection and init',
    async () => {
      const server = await start((s) => s.withPatResponse(AZURE.key, MISSING));
      const result = await harness.run('init --bind --non-interactive');
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("run 'sonar init' again");
      expect(result.stderr).not.toContain('sonar import');
      expectNoCreation(server);
    },
    TIMEOUT,
  );

  for (const missing of [true, false]) {
    it.each(['explicit flag', 'closed stdin', 'CI'])(
      `matches execution failure when a dry run cannot connect a token (missing=${missing}, mode=%s)`,
      async (mode) => {
        const server = await start((s) =>
          s.withPatResponse(
            AZURE.key,
            missing ? MISSING : { status: 400, message: 'Invalid personal access token' },
          ),
        );
        const command = `init --bind${mode === 'explicit flag' ? ' --non-interactive' : ''}`;
        const extraEnv =
          mode === 'CI' ? { ...ENV, CI: 'true' } : { CI: 'false', SONARQUBE_CLI_MOCK_TTY: '' };
        const preview = await harness.run(`${command} --dry-run`, { extraEnv });
        const execution = await harness.run(command, { extraEnv });
        expect(preview.exitCode).toBe(1);
        expect(preview.exitCode).toBe(execution.exitCode);
        expect(preview.stderr).toBe(execution.stderr);
        expect(preview.stderr).toContain("run 'sonar init' again");
        expect(preview.stdout).not.toContain('Would create a project bound');
        expect(preview.stdout).not.toContain('Connect your DevOps platform personal access token');
        expect(
          server.getRecordedRequests().filter((r) => r.path.endsWith('check_pat')),
        ).toHaveLength(2);
        expect(
          server.getRecordedRequests().some((r) => r.path.includes('search_azure_repos')),
        ).toBe(false);
        expectNoCreation(server);
      },
      TIMEOUT,
    );
  }

  it(
    'previews noninteractive binding when a valid token is already connected',
    async () => {
      const server = await start();
      const result = await harness.run('init --bind --non-interactive --dry-run');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Would create a project bound');
      expect(result.stdout).toContain('on SonarQube Server');
      expect(result.stdout).not.toContain('token would first be connected');
      expect(server.getRecordedRequests().filter((r) => r.path.endsWith('check_pat'))).toHaveLength(
        1,
      );
      expect(server.getRecordedRequests().some((r) => r.path.includes('search_azure_repos'))).toBe(
        false,
      );
      expectNoCreation(server);
    },
    TIMEOUT,
  );

  for (const explicit of [false, true]) {
    it(
      `handles declined token consent (explicit bind: ${explicit})`,
      async () => {
        const server = await start((s) => s.withPatResponse(AZURE.key, MISSING));
        const session = harness.runInteractive(explicit ? 'init --bind' : 'init', {
          extraEnv: ENV,
        });
        if (!explicit) {
          await session.waitText('How do you want to set up this repo');
          session.keyEnter();
        }
        await session.decline('Connect your DevOps platform personal access token');
        await session.decline('Set up your coding agents');
        const result = await session.waitFinish();
        expect(result.exitCode).toBe(0);
        expectNoCreation(server);
        expect(
          server.getRecordedRequests().filter((r) => r.path.endsWith('check_pat')),
        ).toHaveLength(1);
      },
      TIMEOUT,
    );
  }

  it(
    'waits for the token only after consent, then completes the same run',
    async () => {
      const server = await start((s) =>
        s.withPatResponses(AZURE.key, [MISSING, MISSING, { status: 204 }]),
      );
      const session = harness.runInteractive('init --bind', { extraEnv: ENV });
      await session.accept('Connect your DevOps platform personal access token');
      await session.decline('Set up your coding agents');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      expect(creations(server)).toHaveLength(1);
    },
    TIMEOUT,
  );
  it(
    'uses init in the token wait timeout hint',
    async () => {
      const server = await start((s) => s.withPatResponse(AZURE.key, MISSING));
      const session = harness.runInteractive('init --bind', {
        extraEnv: { ...ENV, [ENV_IMPORT_PAT_WAIT_TIMEOUT_MS]: '100' },
      });
      await session.accept('Connect your DevOps platform personal access token');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Timed out waiting');
      expect(result.stderr).toContain("run 'sonar init' again");
      expect(result.stderr).not.toContain('sonar import');
      expectNoCreation(server);
    },
    TIMEOUT,
  );

  describe('monorepo binding', () => {
    const roots = 'api web';
    const projectKey = (folder: string) =>
      generateProjectProposal(
        join(harness.cwd.path, folder),
        'https://dev.azure.com/example/project/_git/repository',
        undefined,
      ).projectKey;

    function expectOneBindDecision(outcome = 'success') {
      const events = readProjectInitEvents(harness.sonarUserHome.path);
      expect(events).toHaveLength(2);
      for (const event of events) {
        expect(
          (event.event_payload.steps as string[]).filter((step) =>
            step.startsWith('project_bind:'),
          ),
        ).toEqual([`project_bind:${outcome}`]);
      }
    }

    beforeEach(() => {
      harness.cwd.writeFile('api/.keep', '');
      harness.cwd.writeFile('web/.keep', '');
    });

    it.each(['--bind --non-interactive', '--non-interactive'])(
      'creates both projects with one setting and token check: %s',
      async (flags) => {
        const server = await start();
        const result = await harness.run(`init ${roots} ${flags}`);
        expect(result.exitCode).toBe(0);
        const bodies = creations(server).map(
          (r) =>
            JSON.parse(r.body!) as {
              projectKey: string;
              monorepo: boolean;
              devOpsPlatformSettingId: string;
            },
        );
        expect(bodies.map((b) => b.projectKey)).toEqual([projectKey('api'), projectKey('web')]);
        for (const body of bodies)
          expect(body).toMatchObject({ monorepo: true, devOpsPlatformSettingId: AZURE.id });
        expect(
          server.getRecordedRequests().filter((r) => r.path.endsWith('check_pat')),
        ).toHaveLength(1);
        const config = JSON.parse(harness.cwd.file('.sonar-config.json').asText());
        expect(config.projects).toMatchObject([
          { path: 'api', projectKey: projectKey('api') },
          { path: 'web', projectKey: projectKey('web') },
        ]);
        expectNoCloudOrganizationRequests(server);
      },
      TIMEOUT,
    );

    it(
      'offers several projects on Server and starts with an empty picker',
      async () => {
        harness.state().withTelemetryEnabled();
        const server = await start();
        const session = harness.runInteractive('init', { extraEnv: ENV });
        await session.waitText('Set up several projects in this repo');
        session.keyDown();
        session.keyEnter();
        await session.waitText('Choose the project folders');
        expect(session.output()).not.toContain('1 selected');
        for (const [index, name] of ['api', 'web'].entries()) {
          session.write(name);
          await session.waitText('1 match');
          session.keyTab();
          await session.waitText(`${index + 1} selected`);
          session.write('\x7f'.repeat(name.length));
        }
        session.keyEnter();
        await session.accept('Bind the 2 new projects');
        await session.decline('Set up your coding agents');
        const result = await session.waitFinish();
        expect(result.exitCode).toBe(0);
        expect(creations(server)).toHaveLength(2);
        expect(JSON.parse(harness.cwd.file('.sonar-config.json').asText()).projects).toMatchObject([
          { path: 'api', projectKey: projectKey('api') },
          { path: 'web', projectKey: projectKey('web') },
        ]);
      },
      TIMEOUT,
    );

    it(
      'asks for binding consent once',
      async () => {
        const server = await start();
        const session = harness.runInteractive(`init ${roots}`, { extraEnv: ENV });
        await session.accept('Bind the 2 new projects');
        await session.decline('Set up your coding agents');
        const result = await session.waitFinish();
        expect(result.exitCode).toBe(0);
        expect(creations(server)).toHaveLength(2);
      },
      TIMEOUT,
    );

    it(
      'keeps the bind hint and cancellation reason after binding is declined',
      async () => {
        harness.state().withTelemetryEnabled();
        const server = await start();
        const session = harness.runInteractive(`init ${roots}`, { extraEnv: ENV });
        await session.decline('Bind the 2 new projects');
        await session.decline('Set up your coding agents');
        const result = await session.waitFinish();
        expect(result.stdout).toContain('or use --bind.');
        const events = readProjectInitEvents(harness.sonarUserHome.path);
        expect(events).toHaveLength(2);
        for (const event of events) expect(event.event_payload.failure_reason).toBe('cancelled');
        expectNoCreation(server);
      },
      TIMEOUT,
    );

    it(
      'reports the supported remote requirement for every new folder',
      async () => {
        git(
          ['remote', 'set-url', 'origin', 'https://example.org/team/repository.git'],
          harness.cwd.path,
        );
        const server = await start();
        const result = await harness.run(`init ${roots} --bind --non-interactive`);
        const output = combined(result);
        expect(output).toContain('Failed (2)');
        expect(output.match(/--bind is unavailable:/g)).toHaveLength(2);
        expect(output).toContain('GitHub, Azure DevOps, GitLab.com, or Bitbucket Cloud git remote');
        expect(output).not.toContain('SonarQube Cloud only');
        expectNoCreation(server);
      },
      TIMEOUT,
    );

    it(
      'does not treat a project key or repository name as an edition rejection',
      async () => {
        const server = await start((s) =>
          s.withBoundProjectFailure(
            'repository',
            409,
            "project key 'acme_monorepo_api' already exists with a different name",
          ),
        );
        const result = await harness.run(`init ${roots} --bind --non-interactive`);
        const output = combined(result);
        expect(output).toContain('Failed (2)');
        expect(output).toContain('acme_monorepo_api');
        expect(output).not.toContain('Enterprise Edition');
        expect(creations(server)).toHaveLength(2);
        expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'rejects ambiguous settings before creation',
      async () => {
        harness.state().withTelemetryEnabled();
        const server = await start((s) => s.withDopSettings([OTHER, AZURE]));
        const result = await harness.run(`init ${roots} --bind --non-interactive`);
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain('--dop-setting <key>');
        expectNoCreation(server);
        expectOneBindDecision('failed');
        for (const event of readProjectInitEvents(harness.sonarUserHome.path)) {
          expect(event.event_payload.stopped_at).toBe('project_bind');
          expect(event.event_payload.failure_reason).toBe('unknown');
        }
      },
      TIMEOUT,
    );

    it(
      'uses one explicit setting for the batch',
      async () => {
        const server = await start((s) => s.withDopSettings([OTHER, AZURE]));
        const result = await harness.run(
          `init ${roots} --bind --non-interactive --dop-setting my-azure`,
        );
        expect(result.exitCode).toBe(0);
        expect(creations(server)).toHaveLength(2);
        for (const r of creations(server))
          expect(JSON.parse(r.body!).devOpsPlatformSettingId).toBe(AZURE.id);
      },
      TIMEOUT,
    );

    for (const explicit of [false, true]) {
      it(
        `creates nothing after token refusal (explicit: ${explicit})`,
        async () => {
          harness.state().withTelemetryEnabled();
          const server = await start((s) => s.withPatResponse(AZURE.key, MISSING));
          const session = harness.runInteractive(`init ${roots}${explicit ? ' --bind' : ''}`, {
            extraEnv: ENV,
          });
          if (!explicit) await session.accept('Bind the 2 new projects');
          await session.decline('Connect your DevOps platform personal access token');
          await session.decline('Set up your coding agents');
          const result = await session.waitFinish();
          expect(result.exitCode).toBe(0);
          const output = combined(result);
          expect(output).toContain('Failed (2)');
          if (explicit) {
            expect(
              output.match(/The personal access token was not connected. Nothing was created./g),
            ).toHaveLength(2);
            expect(output).not.toContain('No project was linked or created');
          } else {
            expect(output.match(/No project was linked or created/g)).toHaveLength(2);
            expect(output).toContain('or use --bind.');
            expect(output).not.toContain(
              'The personal access token was not connected. Nothing was created.',
            );
          }
          expectNoCreation(server);
          expectOneBindDecision('declined');
        },
        TIMEOUT,
      );

      it(
        `handles missing integration (explicit: ${explicit})`,
        async () => {
          harness.state().withTelemetryEnabled();
          const server = await start((s) => s.withDopSettings([]));
          const result = await harness.run(
            `init ${roots} --non-interactive${explicit ? ' --bind' : ''}`,
          );
          expect(result.exitCode).toBe(0);
          expect(combined(result)).toContain('Administration > DevOps Platform Integration');
          const output = combined(result);
          expect(output).toContain('Failed (2)');
          if (explicit) {
            expect(output).not.toContain('No project was linked or created');
          } else {
            expect(output).toContain('No project was linked or created');
            expect(output).not.toContain('or use --bind');
            const events = readProjectInitEvents(harness.sonarUserHome.path);
            expect(events).toHaveLength(2);
            for (const event of events) {
              expect(event.event_payload.failure_reason).toBe('no_project_available');
              expect(event.event_payload.init_path).toBe('no_project');
              expect(event.event_payload.stopped_at).toBe('link');
              expect(event.event_payload.steps).not.toContain('create_project:failed');
            }
          }
          expectNoCreation(server);
          expectOneBindDecision(explicit ? 'failed' : 'skipped');
        },
        TIMEOUT,
      );
    }

    it.each([false, true])(
      'previews without mutation (missing token: %s)',
      async (missing) => {
        const server = await start((s) => {
          if (missing) s.withPatResponse(AZURE.key, MISSING);
        });
        const result = await harness.run(`init ${roots} --bind --dry-run`, { extraEnv: ENV });
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toMatch(/Would create project '.+' for api, bound to the repository/);
        expect(result.stdout).toMatch(/Would create project '.+' for web, bound to the repository/);
        if (missing) expect(result.stdout).toContain('token would first be connected');
        expectNoCreation(server);
        expect(
          server.getRecordedRequests().some((r) => r.path.includes('search_azure_repos')),
        ).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'keeps an existing link when the server rejects the new binding',
      async () => {
        const server = await start((s) =>
          s
            .withProject(projectKey('api'))
            .withBoundProjectFailure('repository', 400, 'Monorepo binding is not supported'),
        );
        const result = await harness.run(
          `init api=${projectKey('api')} web --bind --non-interactive`,
        );
        expect(result.exitCode).toBe(0);
        expect(creations(server)).toHaveLength(1);
        expect(combined(result)).toContain('Monorepo binding is not supported');
        expect(combined(result)).toContain('Enterprise Edition or higher');
        expect(harness.cwd.file('.sonar-config.json').asText()).toContain(projectKey('api'));
        expect(harness.cwd.file('.sonar-config.json').asText()).not.toContain(projectKey('web'));
      },
      TIMEOUT,
    );

    it(
      'does not repeat the edition requirement the server already stated',
      async () => {
        const server = await start((s) =>
          s.withBoundProjectFailure(
            'repository',
            400,
            'Monorepo binding requires SonarQube Server Enterprise Edition.',
          ),
        );
        const result = await harness.run(`init ${roots} --bind --non-interactive`);
        // Once per failed root: the server's own wording, with no appended suffix.
        expect(combined(result).match(/Enterprise Edition/g)).toHaveLength(2);
        expect(combined(result)).not.toContain('Enterprise Edition or higher');
        expect(creations(server)).toHaveLength(2);
      },
      TIMEOUT,
    );

    it.each([403, 409])(
      'does not suggest an edition upgrade for an unrelated failure (%s)',
      async (status) => {
        harness.state().withTelemetryEnabled();
        const server = await start((s) =>
          s.withBoundProjectFailure('repository', status, 'Project creation denied'),
        );
        const result = await harness.run(`init ${roots} --bind --non-interactive`);
        expect(combined(result)).toContain('Failed (2)');
        expect(combined(result)).not.toContain('Enterprise Edition');
        expect(creations(server)).toHaveLength(2);
        // The decision to bind was made; each root's failure is reported in its own result.
        expectOneBindDecision('success');
      },
      TIMEOUT,
    );

    it(
      'records a bind decision for each folder',
      async () => {
        harness.state().withTelemetryEnabled();
        await start();
        const result = await harness.run(`init ${roots} --bind --non-interactive`);
        expect(result.exitCode).toBe(0);
        const events = readProjectInitEvents(harness.sonarUserHome.path);
        expect(events).toHaveLength(2);
        for (const event of events)
          expect(event.event_payload.steps).toContain('project_bind:success');
      },
      TIMEOUT,
    );

    it(
      'selects a setting once for both folders',
      async () => {
        const server = await start((s) => s.withDopSettings([OTHER, AZURE]));
        const session = harness.runInteractive(`init ${roots} --bind`, { extraEnv: ENV });
        await session.waitText('Which DevOps platform');
        session.keyDown();
        session.keyEnter();
        await session.decline('Set up your coding agents');
        const result = await session.waitFinish();
        expect(result.exitCode).toBe(0);
        expect(creations(server)).toHaveLength(2);
        for (const r of creations(server))
          expect(JSON.parse(r.body!).devOpsPlatformSettingId).toBe(AZURE.id);
      },
      TIMEOUT,
    );

    it(
      'waits for token consent before creating both projects',
      async () => {
        const server = await start((s) =>
          s.withPatResponses(AZURE.key, [MISSING, { status: 204 }]),
        );
        const session = harness.runInteractive(`init ${roots} --bind`, { extraEnv: ENV });
        await session.waitText('Connect your DevOps platform personal access token');
        expect(creations(server)).toHaveLength(0);
        session.keyEnter();
        await session.decline('Set up your coding agents');
        const result = await session.waitFinish();
        expect(result.exitCode).toBe(0);
        expect(creations(server)).toHaveLength(2);
      },
      TIMEOUT,
    );

    it.each(['', ' --dry-run'])(
      'reports the missing token without a terminal: %s',
      async (preview) => {
        const server = await start((s) => s.withPatResponse(AZURE.key, MISSING));
        const result = await harness.run(`init ${roots} --bind --non-interactive${preview}`);
        expect(combined(result)).toContain("run 'sonar init' again");
        expect(combined(result)).not.toContain('sonar import');
        expectNoCreation(server);
      },
      TIMEOUT,
    );

    it(
      'links an existing folder and binds only the new folder',
      async () => {
        const server = await start((s) => s.withProject(projectKey('api')));
        const result = await harness.run(
          `init api=${projectKey('api')} web --bind --non-interactive`,
        );
        expect(result.exitCode).toBe(0);
        expect(creations(server)).toHaveLength(1);
        expect(JSON.parse(creations(server)[0].body!).projectKey).toBe(projectKey('web'));
        const config = harness.cwd.file('.sonar-config.json').asText();
        expect(config).toContain(projectKey('api'));
        expect(config).toContain(projectKey('web'));
      },
      TIMEOUT,
    );

    it(
      'reports both folders when the edition rejects monorepo creation',
      async () => {
        const server = await start((s) =>
          s.withBoundProjectFailure('repository', 400, 'Monorepo binding is not supported'),
        );
        const result = await harness.run(`init ${roots} --bind --non-interactive`);
        const output = combined(result);
        expect(output).toContain('Failed (2)');
        expect(output).toContain('Enterprise Edition or higher');
        expect(creations(server)).toHaveLength(2);
        expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
      },
      TIMEOUT,
    );
  });
});
