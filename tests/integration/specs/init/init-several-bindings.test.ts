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

// Integration tests for `sonar init` in a repository bound to several SonarQube projects.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { generateProjectProposal } from '@/commands/init/key-proposal.ts';

import { readInitExecutedEvents } from '../../../_common/telemetry-helpers.ts';
import { type FakeSonarQubeServer, TestHarness } from '../../harness';
import { git, initGitRepo } from '../hook/git-test-helpers.ts';

const TOKEN = 'init-token';
const ORG = 'my-org';
const GITHUB_REMOTE = 'https://github.com/example/repository.git';
const AZURE_REMOTE = 'https://dev.azure.com/example/project/_git/repository';
const AZURE = {
  id: 'azure-id',
  key: 'my-azure',
  type: 'azure',
  url: 'https://dev.azure.com/example',
};
const TIMEOUT = { timeout: 30000 };
const INTEGRATE_PROMPT = 'Set up your coding agents';
const UNCHECKED = 'Could not check whether this repository is already bound';

type Builder = ReturnType<TestHarness['newFakeServer']>;
type Session = ReturnType<TestHarness['runInteractive']>;

describe('sonar init: repository bound to several projects', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    harness.cwd.writeFile('api/package.json', '{}');
    harness.cwd.writeFile('web/package.json', '{}');
    harness.cwd.writeFile('docs/package.json', '{}');
  });

  /** The connection the fake server records, which `.sonar-config.json` entries must match. */
  let connection: { serverUrl: string; organization?: string } = { serverUrl: '' };

  /** Maps folders to projects in `.sonar-config.json`, as an earlier run would have. */
  function mapFolders(entries: [projectKey: string, path: string][]) {
    harness.cwd.writeFile(
      '.sonar-config.json',
      JSON.stringify({
        projects: entries.map(([projectKey, path]) => ({ projectKey, path, ...connection })),
      }),
    );
  }

  afterEach(async () => {
    await harness.dispose();
  });

  function linkedPaths(): string[][] {
    type Entry = { projectKey: string; path: string };
    const config = harness.cwd.file('.sonar-config.json').asJson() as {
      project?: Entry;
      projects?: Entry[];
    };
    return (config.projects ?? (config.project ? [config.project] : [])).map(
      ({ projectKey, path }) => [projectKey, path],
    );
  }

  function creations(server: FakeSonarQubeServer) {
    return server
      .getRecordedRequests()
      .filter(
        (r) =>
          r.method === 'POST' &&
          (r.path === '/api/v2/dop-translation/bound-projects' ||
            r.path === '/api/alm_integrations/import_github_project' ||
            r.path === '/api/alm_integration/provision_monorepo_projects' ||
            r.path === '/api/projects/create'),
      );
  }

  /** Ticks the folder `name` found by search, then clears the search; `selected` is the count so far. */
  async function tick(session: Session, name: string, selected: number) {
    session.write(name);
    await session.waitText('1 match');
    session.keyTab();
    await session.waitText(`${selected} selected`);
    session.write('\x7f'.repeat(name.length));
  }

  const setups = [
    {
      product: 'SonarQube Cloud',
      remote: GITHUB_REMOTE,
      organization: ORG as string | undefined,
      start: async (keys: string[], { bindable = false, unbound = [] as string[] } = {}) => {
        git(['remote', 'add', 'origin', GITHUB_REMOTE], harness.cwd.path);
        const builder: Builder = harness
          .newFakeServer()
          .asSonarCloud()
          .withAuthToken(TOKEN)
          .withOrganizations([
            {
              key: ORG,
              name: ORG,
              actions: { admin: true },
              ...(bindable && { alm: { key: 'github' } }),
            },
          ])
          .withGitRemoteBindings(GITHUB_REMOTE, keys);
        if (bindable) {
          builder.withDopRepositories(ORG, [
            { id: 'repo-1', name: 'repository', slug: 'example/repository' },
          ]);
        }
        [...keys, ...unbound].forEach((key) => builder.withProject(key));
        const server = await builder.start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        connection = { serverUrl: server.recordedAuthServerUrl(), organization: ORG };
        return server;
      },
    },
    {
      product: 'SonarQube Server',
      remote: AZURE_REMOTE,
      organization: undefined,
      start: async (keys: string[], { bindable = false, unbound = [] as string[] } = {}) => {
        git(['remote', 'add', 'origin', AZURE_REMOTE], harness.cwd.path);
        const builder: Builder = harness
          .newFakeServer()
          .withAuthToken(TOKEN)
          .withOrgsLookupError(503)
          .withOrganizationsSearchError(503)
          .withOrganizationBindingsError(503)
          .withDopSettings([AZURE])
          .withProjectBindings(
            keys.map((projectKey) => ({
              projectKey,
              repository: 'repository',
              dopSettingId: AZURE.id,
            })),
          );
        if (bindable) {
          builder.withAzureRepos(AZURE.key, [{ name: 'repository', projectName: 'project' }]);
        }
        [...keys, ...unbound].forEach((key) => builder.withProject(key));
        const server = await builder.start();
        harness.withAuth(server.baseUrl(), TOKEN);
        connection = { serverUrl: server.baseUrl() };
        return server;
      },
    },
  ];

  describe.each(setups)('on $product', ({ remote, organization, start }) => {
    function keyFor(folder: string) {
      return generateProjectProposal(`${harness.cwd.path}/${folder}`, remote, organization)
        .projectKey;
    }

    it(
      'stops without changing anything and names the projects when non-interactive',
      async () => {
        const server = await start(['web-key', 'api-key']);

        const result = await harness.run('init --non-interactive');

        expect(result.exitCode).toBe(1);
        const output = result.stdout + result.stderr;
        expect(output).toContain(
          'This repo has 2 SonarQube projects. Name the folder of each: sonar init <folder>=<key> ...',
        );
        expect(output).toContain('  web-key\n  api-key');
        expect(output).not.toContain(UNCHECKED);
        expect(creations(server)).toHaveLength(0);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'links only the named folder to its matching bound project without a terminal',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        const server = await start([apiKey, webKey]);

        const result = await harness.run('init api --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(linkedPaths()).toEqual([[apiKey, 'api']]);
        expect(creations(server)).toHaveLength(0);
        expect(result.stdout + result.stderr).not.toContain('Choose the project folders');
      },
      TIMEOUT,
    );

    it(
      'asks only for the project of the named folder when its key is ambiguous',
      async () => {
        const server = await start(['web-key', 'api-key']);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init api');
        await session.waitText('Choose the SonarQube project for api');
        expect(session.output()).not.toContain('Choose the project folders');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(linkedPaths()).toEqual([['web-key', 'api']]);
        expect(creations(server)).toHaveLength(0);
      },
      TIMEOUT,
    );

    it(
      'requires an explicit key for an ambiguous named folder without a terminal',
      async () => {
        const server = await start(['web-key', 'api-key']);

        const result = await harness.run('init api --non-interactive');

        expect(result.exitCode).toBe(1);
        expect(result.stdout + result.stderr).toContain('sonar init <folder>=<key>');
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
        expect(creations(server)).toHaveLength(0);
      },
      TIMEOUT,
    );

    it(
      'starts with the folders ticked whose generated key a bound project has, and links them',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        const server = await start([apiKey, webKey]);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText(`This repo has 2 SonarQube projects: ${apiKey}, ${webKey}`);
        await session.waitText('Choose the project folders');
        await session.waitText('2 selected');
        expect(session.output()).toContain(`→ ${apiKey}`);
        expect(session.output()).toContain(`→ ${webKey}`);
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).not.toContain(UNCHECKED);
        expect(result.stdout).not.toContain('Choose the SonarQube project for');
        expect(result.stdout + result.stderr).not.toContain('no folder here');
        expect(linkedPaths()).toEqual([
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);
        expect(creations(server)).toHaveLength(0);
      },
      TIMEOUT,
    );

    it(
      'asks which bound project a folder is when its generated key names none, and creates nothing for the first choice',
      async () => {
        const server = await start(['web-key', 'api-key']);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText('Choose the project folders');
        await tick(session, 'web', 1);
        session.keyEnter();
        await session.waitText('Choose the SonarQube project for web');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(linkedPaths()).toEqual([['web-key', 'web']]);
        expect(creations(server)).toHaveLength(0);
        expect(result.stdout + result.stderr).toContain(
          "1 SonarQube project of this repo has no folder here: api-key. If that is not intentional, run 'sonar init' to choose its folder, or name it with 'sonar init <folder>=<key>'.",
        );
      },
      TIMEOUT,
    );

    it.skipIf(organization === undefined)(
      'creates a new bound project for a folder when the user picks the option after the bound keys',
      async () => {
        const server = await start(['web-key', 'api-key'], { bindable: true });
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText('Choose the project folders');
        await tick(session, 'web', 1);
        session.keyEnter();
        await session.waitText('Create a new project for this folder');
        session.keyDown();
        session.keyDown();
        session.keyEnter();
        await session.waitText('to the repository');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(creations(server)).toHaveLength(1);
        expect(linkedPaths().map(([, path]) => path)).toEqual(['web']);
        expect(linkedPaths()[0]?.[0]).not.toMatch(/^(web|api)-key$/);
      },
      TIMEOUT,
    );

    it(
      'offers no new project with --link, even where one could be created',
      async () => {
        const server = await start(['web-key', 'api-key'], { bindable: true });
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init --link');
        await session.waitText('Choose the project folders');
        await tick(session, 'web', 1);
        session.keyEnter();
        await session.waitText('Choose the SonarQube project for web');
        expect(session.output()).not.toContain('Create a new project for this folder');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        await session.waitFinish();

        expect(creations(server)).toHaveLength(0);
      },
      TIMEOUT,
    );

    it.skipIf(organization === undefined)(
      'still offers a new project for a folder once every bound project has a folder',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        const server = await start([apiKey, webKey], { bindable: true });
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText('2 selected');
        await tick(session, 'docs', 3);
        session.keyEnter();
        await session.waitText('Choose the SonarQube project for docs');
        expect(session.output()).toContain('Create a new project for this folder');
        session.keyEnter();
        await session.waitText('to the repository');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).not.toContain('was left out');
        expect(creations(server)).toHaveLength(1);
        expect(linkedPaths().map(([, path]) => path)).toContain('docs');
      },
      TIMEOUT,
    );

    it(
      'keeps a folder the user unticks out, and names its project as having no folder',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        await start([apiKey, webKey]);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText('2 selected');
        session.write('web');
        await session.waitText('1 match');
        session.keyTab();
        await session.waitText('1 selected');
        session.write('\x7f'.repeat('web'.length));
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(linkedPaths()).toEqual([[apiKey, 'api']]);
        expect(result.stdout + result.stderr).toContain(
          `1 SonarQube project of this repo has no folder here: ${webKey}. If that is not intentional`,
        );
      },
      TIMEOUT,
    );

    it(
      'offers only the bound projects without a folder when one folder is mapped already',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        await start([apiKey, webKey]);
        mapFolders([[apiKey, 'api']]);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText(
          `This repo has 2 SonarQube projects, and 1 has no folder here: ${webKey}`,
        );
        await session.waitText('1 selected');
        expect(session.output()).toContain(`linked to ${apiKey}`);
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).not.toContain('of this repo has no folder here');
        expect(linkedPaths()).toEqual([
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);
      },
      TIMEOUT,
    );

    it(
      'does not say everything is set up while a bound project has no folder',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        await start([apiKey, webKey, 'docs-key']);
        mapFolders([
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);

        const result = await harness.run('init --non-interactive');

        expect(result.exitCode).toBe(0);
        const output = result.stdout + result.stderr;
        expect(output).toContain('This directory is already linked to the SonarQube projects');
        expect(output).not.toContain('Already set up. Nothing changed.');
        expect(output).toContain(
          "1 SonarQube project of this repo has no folder here: docs-key. If that is not intentional, run 'sonar init' to choose its folder",
        );
        expect(linkedPaths()).toEqual([
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);
      },
      TIMEOUT,
    );

    it(
      'opens the folders for the missing project in a terminal once the others are mapped',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        await start([apiKey, webKey, 'docs-key']);
        mapFolders([
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText(
          'This repo has 3 SonarQube projects, and 1 has no folder here: docs-key',
        );
        await tick(session, 'docs', 1);
        session.keyEnter();
        await session.waitText('Choose the SonarQube project for docs');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain('Already set up. Nothing changed.');
        expect(linkedPaths()).toEqual([
          [apiKey, 'api'],
          [webKey, 'web'],
          ['docs-key', 'docs'],
        ]);
      },
      TIMEOUT,
    );

    it(
      'names only the first few of many bound projects without a folder',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        const others = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];
        await start([apiKey, webKey, ...others]);
        mapFolders([
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);

        const result = await harness.run('init --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).toContain(
          "7 SonarQube projects of this repo have no folder here: p1, p2, p3, p4, p5, …and 2 more. If that is not intentional, run 'sonar init' to choose their folders, or name them with",
        );
        expect(result.stdout + result.stderr).not.toContain('p6');
        expect(linkedPaths()).toEqual([
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);
      },
      TIMEOUT,
    );

    it(
      'still creates one more bound project with --bind',
      async () => {
        await start(['web-key', 'api-key'], { bindable: true });

        const result = await harness.run('init --bind --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project');
        expect(result.stdout + result.stderr).not.toContain('This repo has 2 SonarQube projects');
      },
      TIMEOUT,
    );

    it(
      'reports what is linked when the user leaves the folders of a partly set up repo',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        await start([apiKey, webKey, 'docs-key']);
        mapFolders([
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText('Choose the project folders');
        session.keyCtrlC();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        const output = result.stdout + result.stderr;
        expect(output).not.toContain('Onboarding cancelled');
        expect(output).toContain('This directory is already linked to the SonarQube projects');
        expect(output).toContain('1 SonarQube project of this repo has no folder here: docs-key.');
        expect(linkedPaths()).toEqual([
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);
      },
      TIMEOUT,
    );

    it(
      'still ends the onboarding when the folders of a fresh repo are left',
      async () => {
        await start(['web-key', 'api-key']);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText('Choose the project folders');
        session.keyCtrlC();
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(1);
        expect(result.stdout + result.stderr).toContain('Onboarding cancelled.');
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'reports a run that stops at the bound projects as a monorepo run',
      async () => {
        harness.state().withTelemetryEnabled();
        await start(['web-key', 'api-key']);

        const result = await harness.run('init --non-interactive');

        expect(result.exitCode).toBe(1);
        const events = readInitExecutedEvents(harness.sonarUserHome.path);
        expect(events).toHaveLength(1);
        expect(events[0].event_payload).toMatchObject({ is_monorepo: true, stopped_at: 'detect' });
      },
      TIMEOUT,
    );

    it(
      'opens the parents of a committed folder a bound project is for, and ticks it',
      async () => {
        harness.cwd.writeFile('lvl/gradle-hello/build.gradle', '');
        git(['add', '-A'], harness.cwd.path);
        git(['commit', '-m', 'folders'], harness.cwd.path);
        const nestedKey = keyFor('lvl/gradle-hello');
        const apiKey = keyFor('api');
        await start([nestedKey, apiKey]);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText('2 selected');
        expect(session.output()).toContain(`gradle-hello  → ${nestedKey}`);
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(linkedPaths()).toEqual([
          [apiKey, 'api'],
          [nestedKey, 'lvl/gradle-hello'],
        ]);
      },
      TIMEOUT,
    );

    it(
      'also opens the parents of a folder moved there without a commit',
      async () => {
        harness.cwd.writeFile('lvl/gradle-hello/build.gradle', '');
        const nestedKey = keyFor('lvl/gradle-hello');
        const apiKey = keyFor('api');
        await start([nestedKey, apiKey]);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText('2 selected');
        expect(session.output()).toContain(`gradle-hello  → ${nestedKey}`);
        session.keyCtrlC();
        await session.waitFinish();
      },
      TIMEOUT,
    );

    it(
      'leaves the parent of a git-ignored folder closed until the user opens it',
      async () => {
        harness.cwd.writeFile('.gitignore', 'lvl/\n');
        harness.cwd.writeFile('lvl/gradle-hello/build.gradle', '');
        const nestedKey = keyFor('lvl/gradle-hello');
        const apiKey = keyFor('api');
        await start([nestedKey, apiKey]);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText('1 selected');
        expect(session.output()).not.toContain(`gradle-hello  → ${nestedKey}`);
        session.keyCtrlC();
        await session.waitFinish();
      },
      TIMEOUT,
    );

    it(
      'keeps a ticked folder mapped to a project the repo is not bound to',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        await start([apiKey, webKey], { unbound: ['docs-key'] });
        mapFolders([['docs-key', 'docs']]);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init');
        await session.waitText('2 selected');
        await tick(session, 'docs', 3);
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain('Choose the SonarQube project for docs');
        expect(result.stdout + result.stderr).not.toContain('docs was left out');
        expect(linkedPaths()).toEqual([
          ['docs-key', 'docs'],
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);
      },
      TIMEOUT,
    );

    it(
      'does not offer the rest of the monorepo from inside a linked folder',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        await start([apiKey, webKey, 'docs-key']);
        mapFolders([
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });

        const session = harness.runInteractive('init api');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain('Choose the project folders');
        expect(result.stdout).toContain(`already linked to the SonarQube project '${apiKey}'`);
        expect(result.stdout + result.stderr).not.toContain('no folder here');
      },
      TIMEOUT,
    );

    it(
      'says nothing is left once every bound project has a folder',
      async () => {
        const apiKey = keyFor('api');
        const webKey = keyFor('web');
        await start([apiKey, webKey]);
        mapFolders([
          [apiKey, 'api'],
          [webKey, 'web'],
        ]);

        const result = await harness.run('init --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Already set up. Nothing changed.');
        expect(result.stdout + result.stderr).not.toContain('no folder here');
      },
      TIMEOUT,
    );
  });
});
