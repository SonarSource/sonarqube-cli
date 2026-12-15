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

// Integration tests for `sonar link`

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { SONARCLOUD_AU_URL, SONARCLOUD_URL, SONARCLOUD_US_URL } from '@/core/config-constants.ts';

import { TestHarness } from '../../harness';
import { initGitRepo } from '../hook/git-test-helpers.ts';

const SERVER_URL = 'https://sonarqube.example.com';

describe('sonar link', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it('exits with code 1 and prompts to authenticate when no auth is configured', async () => {
    const result = await harness.run('link my_project');

    expect(result.exitCode).toBe(1);
    expect(result.stdout + result.stderr).toContain('Not authenticated');
  });

  it('writes to the current directory and warns when not run inside a git repository', async () => {
    harness.withAuth(SERVER_URL, 'test-token');

    const result = await harness.run('link my_project');

    expect(result.exitCode).toBe(0);
    expect(result.stdout + result.stderr).toContain('No git repository found');
    // Nothing to commit outside a repository, so the sharing hint must not appear.
    expect(result.stdout).not.toContain('Commit .sonar-config.json to share it.');
    expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
      project: { serverUrl: SERVER_URL, projectKey: 'my_project', path: '.' },
    });
  });

  it.each(['--path services/api', '--path', '--monorepo'])(
    'rejects the removed %s with a hint to name the folders, without writing',
    async (option) => {
      harness.withAuth(SERVER_URL, 'test-token');

      const result = await harness.run(`link my_project ${option}`);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('--path and --monorepo are no longer supported.');
      expect(result.stderr).toContain(
        'Name the folders instead: sonar link services/api=<key> services/web=<key>',
      );
      expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
    },
  );

  it('rejects the removed options before sign-in, so a logged-out run gets the hint too', async () => {
    const result = await harness.run('link --path services/api');

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('--path and --monorepo are no longer supported.');
    expect(result.stderr).not.toContain('Not authenticated');
  });

  describe('inside a git repository', () => {
    beforeEach(() => {
      // resolveGitRepoRoot() shells out to `git rev-parse --show-toplevel`, so a real repo is required.
      initGitRepo(harness.cwd.path);
    });

    it('writes a Server entry derived from an on-premise connection', async () => {
      harness.withAuth(SERVER_URL, 'test-token');

      const result = await harness.run('link my_project');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`Linked ${harness.cwd.path} to project my_project`);
      expect(result.stdout).toContain(
        `Config saved to ${join(harness.cwd.path, '.sonar-config.json')}`,
      );
      expect(result.stdout).toContain('Commit .sonar-config.json to share it.');
      expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
        project: { serverUrl: SERVER_URL, projectKey: 'my_project', path: '.' },
      });
    });

    it('links the repository root for a bare key', async () => {
      harness.withAuth(SERVER_URL, 'test-token');

      const result = await harness.run('link my_project');

      expect(result.exitCode).toBe(0);
      expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
        project: { serverUrl: SERVER_URL, projectKey: 'my_project', path: '.' },
      });
    });

    it('writes a Cloud entry derived from a Cloud connection', async () => {
      harness.withAuth(SONARCLOUD_URL, 'test-token', 'my-org');

      const result = await harness.run('link my_project');

      expect(result.exitCode).toBe(0);
      expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
        project: { region: 'eu', organization: 'my-org', projectKey: 'my_project', path: '.' },
      });
    });

    it.each([
      [`${SONARCLOUD_URL}/`, 'eu'],
      [`${SONARCLOUD_US_URL}/`, 'us'],
      [SONARCLOUD_AU_URL, 'au'],
      [`${SONARCLOUD_AU_URL.toUpperCase()}/`, 'au'],
      [`${SONARCLOUD_URL.toUpperCase()}/`, 'eu'],
    ] as const)('keeps a region entry for production Cloud URL %s', async (serverUrl, region) => {
      harness.withAuth(serverUrl, 'test-token', 'my-org');

      const result = await harness.run('link my_project');

      expect(result.exitCode).toBe(0);
      expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
        project: { region, organization: 'my-org', projectKey: 'my_project', path: '.' },
      });
    });

    it('overwrites an existing entry rather than merging with it', async () => {
      harness.withAuth(SERVER_URL, 'test-token');
      harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          project: {
            serverUrl: 'https://existing.example.com',
            projectKey: 'existing',
            path: 'a',
          },
        }),
      );

      const result = await harness.run('link my_project');

      expect(result.exitCode).toBe(0);
      const file = harness.cwd.file('.sonar-config.json').asJson() as {
        project: { projectKey: string };
      };
      expect(file.project.projectKey).toBe('my_project');
    });

    it.each(['https://sc-staging.io', `${SONARCLOUD_URL}:8443`])(
      'retains the Cloud URL %s in the shared configuration',
      async (serverUrl) => {
        harness.withAuth(serverUrl, 'test-token', 'my-org');

        const result = await harness.run('link my_project');

        expect(result.exitCode).toBe(0);
        expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
          project: { serverUrl, organization: 'my-org', projectKey: 'my_project', path: '.' },
        });
      },
    );

    it('fails when the Cloud connection URL host is not a known Cloud host', async () => {
      harness.withAuth('https://custom-cloud.example.com', 'test-token', 'my-org');

      const result = await harness.run('link my_project');

      expect(result.exitCode).not.toBe(0);
      expect(result.stdout + result.stderr).toContain('SonarQube Cloud server URL host');
    });

    it('fails for a folder outside the repository, before any lookup or write', async () => {
      harness.withAuth(SERVER_URL, 'test-token');

      const result = await harness.run('link ..=my_project');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('is outside the repository');
      expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
    });
  });

  it('replaces an existing projects array for a bare key, warning which mappings it removed', async () => {
    harness.withAuth(SERVER_URL, 'test-token');
    harness.cwd.writeFile('services/api/.keep', '');
    harness.cwd.writeFile(
      '.sonar-config.json',
      JSON.stringify({
        projects: [
          { serverUrl: SERVER_URL, projectKey: 'a', path: '.' },
          { serverUrl: SERVER_URL, projectKey: 'b', path: 'services/api' },
        ],
      }),
    );

    const result = await harness.run('link my_project');

    expect(result.exitCode).toBe(0);
    expect(result.stdout + result.stderr).toContain('Removed the other mappings');
    expect(result.stdout + result.stderr).toContain('(b)');
    expect(result.stdout).toContain('Linked ');
    expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
      project: { serverUrl: SERVER_URL, projectKey: 'my_project', path: '.' },
    });
  });

  it('keeps the settings of the relinked root for a bare key, replacing the others', async () => {
    harness.withAuth(SERVER_URL, 'test-token');
    harness.cwd.writeFile('services/api/.keep', '');
    const settings = { 'sonar.cfamily.compile-commands': 'build/compile_commands.json' };
    harness.cwd.writeFile(
      '.sonar-config.json',
      JSON.stringify({
        projects: [
          { serverUrl: SERVER_URL, projectKey: 'native', path: '.', settings },
          { serverUrl: SERVER_URL, projectKey: 'api', path: 'services/api' },
        ],
      }),
    );

    const result = await harness.run('link native2');

    expect(result.exitCode).toBe(0);
    expect(result.stdout + result.stderr).toContain('(api)');
    expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
      project: { serverUrl: SERVER_URL, projectKey: 'native2', path: '.', settings },
    });
  });

  describe('folder arguments', () => {
    beforeEach(() => {
      initGitRepo(harness.cwd.path);
      harness.cwd.writeFile('services/api/.keep', '');
      harness.cwd.writeFile('services/web/.keep', '');
    });

    async function signInWithProjects(...keys: string[]): Promise<string> {
      const builder = harness.newFakeServer().withAuthToken('test-token');
      for (const key of keys) {
        builder.withProject(key);
      }
      const server = await builder.start();
      harness.withAuth(server.baseUrl(), 'test-token');
      return server.baseUrl();
    }

    it('adds a folder to the existing links, updates repeats in place, and writes a projects array', async () => {
      const serverUrl = await signInWithProjects('legacy', 'api', 'web', 'api2');
      expect((await harness.run('link legacy')).exitCode).toBe(0);
      expect((await harness.run('link services/api=api')).exitCode).toBe(0);
      expect((await harness.run('link services/web=web')).exitCode).toBe(0);

      const result = await harness.run('link ./services/api/=api2');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('(monorepo mapping)');
      expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
        projects: [
          { serverUrl, projectKey: 'legacy', path: '.' },
          { serverUrl, projectKey: 'api2', path: 'services/api' },
          { serverUrl, projectKey: 'web', path: 'services/web' },
        ],
      });
    });

    it('links several folders in one run', async () => {
      const serverUrl = await signInWithProjects('api', 'web');

      const result = await harness.run('link services/api=api services/web=web');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        'Linked 2 folders (monorepo mappings):\n  services/api → api\n  services/web → web',
      );
      expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
        projects: [
          { serverUrl, projectKey: 'api', path: 'services/api' },
          { serverUrl, projectKey: 'web', path: 'services/web' },
        ],
      });
    });

    it('does not look up the key of a bare key, as before', async () => {
      const serverUrl = await signInWithProjects('other');

      const result = await harness.run('link not_on_the_server');

      expect(result.exitCode).toBe(0);
      expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
        project: { serverUrl, projectKey: 'not_on_the_server', path: '.' },
      });
    });

    it('writes nothing when a key does not exist, naming it', async () => {
      await signInWithProjects('api');

      const result = await harness.run('link services/api=api services/web=ghost');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('Project ghost not found.');
      expect(result.stderr).not.toContain('Project api not found.');
      expect(result.stderr).toContain("'sonar link' only links existing projects.");
      expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
    });

    it.each([
      [
        'a folder named twice',
        'services/api=a services/api=b',
        "Folder 'services/api' is named more than once.",
      ],
      [
        'a key named twice',
        'services/api=a services/web=a',
        "Folder arguments name project 'a' more than once.",
      ],
      ['a folder that does not exist', 'missing=a', "Folder 'missing' does not exist."],
      ['a bare key mixed with a folder', 'root_key services/api=a', 'cannot be combined'],
      ['a folder without a key', 'services/api', "'services/api' is not a valid project key."],
      ['a folder with an empty key', 'services/api=', 'Folder key must contain only letters'],
    ])('rejects %s before any lookup or write', async (_name, args, message) => {
      await signInWithProjects('a');

      const result = await harness.run(`link ${args}`);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(message);
      expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
    });

    it('does not overwrite a malformed configuration', async () => {
      await signInWithProjects('api');
      harness.cwd.writeFile('.sonar-config.json', JSON.stringify({ projects: {} }));

      const result = await harness.run('link .=api');

      expect(result.exitCode).not.toBe(0);
      expect(harness.cwd.file('.sonar-config.json').asText()).toBe(
        JSON.stringify({ projects: {} }),
      );
    });

    it('keeps the settings of an entry, also when its folder is linked again', async () => {
      const serverUrl = await signInWithProjects('api', 'native2');
      harness.cwd.writeFile('services/native/.keep', '');
      const settings = { 'sonar.cfamily.compile-commands': 'build/compile_commands.json' };
      const native = {
        projectKey: 'native_project',
        path: 'services/native',
        serverUrl,
        settings,
      };
      const api = { projectKey: 'api', path: 'services/api', serverUrl };
      harness.cwd.writeFile('.sonar-config.json', JSON.stringify({ project: native }));

      expect((await harness.run('link services/api=api')).exitCode).toBe(0);
      expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({ projects: [native, api] });

      const relinked = await harness.run('link services/native=native2');

      expect(relinked.exitCode).toBe(0);
      expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
        projects: [{ ...native, projectKey: 'native2' }, api],
      });
    });

    it('documents the folder syntax in link --help, without the removed options', async () => {
      const result = await harness.run('link --help');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('sonar link services/api=api_project');
      expect(result.stdout).not.toContain('--monorepo');
    });
  });

  describe('without a project key', () => {
    const TIMEOUT = 30_000;

    beforeEach(() => {
      initGitRepo(harness.cwd.path);
    });

    async function signInToServer(): Promise<string> {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('alpha')
        .withProject('beta')
        .start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });
      return server.baseUrl();
    }

    it(
      'fails with a hint to pass the key when the terminal cannot prompt',
      async () => {
        harness.withAuth(SERVER_URL, 'test-token');

        const result = await harness.run('link');

        expect(result.exitCode).not.toBe(0);
        expect(result.stdout + result.stderr).toContain('sonar link <projectKey>');
        expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'proposes a project found in local config once the server confirms it exists',
      async () => {
        const serverUrl = await signInToServer();
        harness.cwd.writeFile(
          'sonar-project.properties',
          `sonar.projectKey=beta\nsonar.host.url=${serverUrl}\n`,
        );

        const session = harness.runInteractive('link');
        await session.accept('Choose the folder to link');
        await session.accept('beta (beta)?');
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(`Linked ${harness.cwd.path} to project beta`);
        expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
          project: { serverUrl, projectKey: 'beta', path: '.' },
        });
      },
      TIMEOUT,
    );

    it(
      'falls back to the search list when the proposal is declined, then links the selection',
      async () => {
        const serverUrl = await signInToServer();
        harness.cwd.writeFile(
          'sonar-project.properties',
          `sonar.projectKey=beta\nsonar.host.url=${serverUrl}\n`,
        );

        const session = harness.runInteractive('link');
        await session.accept('Choose the folder to link');
        await session.decline('beta (beta)?');
        await session.waitText('Choose a project');
        session.write('alpha');
        await session.waitText('1 match');
        session.keyEnter();
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
          project: { serverUrl, projectKey: 'alpha', path: '.' },
        });
      },
      TIMEOUT,
    );

    it(
      'opens the search list straight away when nothing is discovered',
      async () => {
        const serverUrl = await signInToServer();

        const session = harness.runInteractive('link');
        await session.accept('Choose the folder to link');
        await session.waitText('Choose a project');
        await session.waitText('2 projects');
        session.keyEnter();
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
          project: { serverUrl, projectKey: 'alpha', path: '.' },
        });
      },
      TIMEOUT,
    );

    it(
      'fails when the user cancels the search prompt',
      async () => {
        await signInToServer();

        const session = harness.runInteractive('link');
        await session.accept('Choose the folder to link');
        await session.waitText('Choose a project');
        session.keyCtrlC();
        const result = await session.waitFinish();

        expect(result.exitCode).not.toBe(0);
        expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
      },
      TIMEOUT,
    );

    describe('in a repository with folders', () => {
      beforeEach(() => {
        harness.cwd.writeFile('.gitignore', 'build/\n');
        harness.cwd.writeFile('build/output.txt', '');
        harness.cwd.writeFile('.hidden/notes.txt', '');
        harness.cwd.writeFile('services/api/package.json', '{}');
        harness.cwd.writeFile('web/package.json', '{}');
      });

      async function chooseFolders(
        session: ReturnType<typeof harness.runInteractive>,
      ): Promise<void> {
        await session.waitText('Choose another');
        session.keyDown();
        session.keyEnter();
      }

      it(
        'lists the visible top-level folders, then links the one ticked folder as a single project',
        async () => {
          const serverUrl = await signInToServer();

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('Choose the project folders');
          await session.waitText('web');
          const folders = session.output();
          expect(folders).toContain('. (repository root)');
          expect(folders).toContain('services');
          expect(folders).not.toContain('build');
          expect(folders).not.toContain('.hidden');

          session.keyDown();
          session.keyDown();
          session.keyTab();
          await session.waitText('1 selected');
          session.keyEnter();
          await session.waitText('Choose a project');
          await session.waitText('2 projects');
          session.keyEnter();
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain(
            `Linked ${join(harness.cwd.path, 'web')} to project alpha`,
          );
          expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
            project: { serverUrl, projectKey: 'alpha', path: 'web' },
          });
        },
        TIMEOUT,
      );

      it(
        'expands a folder to link one nested inside it',
        async () => {
          const serverUrl = await signInToServer();

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('Choose the project folders');
          await session.waitText('web');
          session.keyDown();
          session.keyRight();
          await session.waitText('api');
          session.keyDown();
          session.keyTab();
          await session.waitText('1 selected');
          session.keyEnter();
          await session.waitText('Choose a project');
          await session.waitText('2 projects');
          session.keyEnter();
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
            project: { serverUrl, projectKey: 'alpha', path: 'services/api' },
          });
        },
        TIMEOUT,
      );

      it(
        'finds an empty folder, which git does not track, by name and links it',
        async () => {
          const serverUrl = await signInToServer();
          mkdirSync(join(harness.cwd.path, 'services', 'api', 'empty-test'));

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('Choose the project folders');
          session.write('test');
          await session.waitText('services/api/empty-test');
          await session.waitText('1 match');
          session.keyTab();
          await session.waitText('1 selected');
          session.keyEnter();
          await session.waitText('Choose a project');
          await session.waitText('2 projects');
          session.keyEnter();
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
            project: { serverUrl, projectKey: 'alpha', path: 'services/api/empty-test' },
          });
        },
        TIMEOUT,
      );

      it(
        'finds a nested folder by name without expanding the tree, leaving ignored ones out',
        async () => {
          const serverUrl = await signInToServer();

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('Choose the project folders');
          session.write('build');
          await session.waitText("No folders match 'build'.");
          session.write('\x7f\x7f\x7f\x7f\x7fapi');
          await session.waitText('1 match');
          session.keyTab();
          await session.waitText('1 selected');
          session.keyEnter();
          await session.waitText('Choose a project');
          await session.waitText('2 projects');
          session.keyEnter();
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
            project: { serverUrl, projectKey: 'alpha', path: 'services/api' },
          });
        },
        TIMEOUT,
      );

      it(
        'ticks search results with Tab, keeping them across searches, and types spaces',
        async () => {
          const serverUrl = await signInToServer();
          harness.cwd.writeFile('web/My App/package.json', '{}');

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('Choose the project folders');
          session.write('api');
          await session.waitText('1 match');
          await session.waitText('Tab select');
          session.keyTab();
          await session.waitText('1 selected');
          session.write('\x7f\x7f\x7fmy app');
          await session.waitText('my app█');
          await session.waitText('web/My App');
          await session.waitText('1 match');
          session.keyTab();
          await session.waitText('2 selected');
          session.keyEnter();

          await session.waitText('Choosing the project for services/api');
          await session.waitText('2 projects');
          session.keyEnter();
          await session.waitText('Choosing the project for web/My App');
          await session.waitText('2 projects');
          session.keyDown();
          session.keyEnter();
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
            projects: [
              { serverUrl, projectKey: 'alpha', path: 'services/api' },
              { serverUrl, projectKey: 'beta', path: 'web/My App' },
            ],
          });
        },
        TIMEOUT,
      );

      it(
        'links each folder ticked at any depth in a monorepo to its own project',
        async () => {
          const serverUrl = await signInToServer();

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('Choose the project folders');
          await session.waitText('web');
          session.keyEnter();
          await session.waitText('Select at least one with Tab.');
          session.keyDown();
          session.keyRight();
          await session.waitText('api');
          session.keyDown();
          session.keyTab();
          session.keyDown();
          session.keyTab();
          await session.waitText('2 selected');
          session.keyEnter();

          await session.waitText('Choosing the project for services/api');
          await session.waitText('2 projects');
          session.keyEnter();
          await session.waitText('Choosing the project for web');
          await session.waitText('2 projects');
          session.keyDown();
          session.keyEnter();
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
            projects: [
              { serverUrl, projectKey: 'alpha', path: 'services/api' },
              { serverUrl, projectKey: 'beta', path: 'web' },
            ],
          });
          expect(result.stdout).toContain(
            'Linked 2 folders (monorepo mappings):\n  services/api → alpha\n  web → beta',
          );
          expect(result.stdout.split('Config saved to')).toHaveLength(2);
        },
        TIMEOUT,
      );

      it(
        'saves none of the ticked folders when a later project prompt is cancelled',
        async () => {
          await signInToServer();

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('Choose the project folders');
          await session.waitText('web');
          session.keyDown();
          session.keyTab();
          session.keyDown();
          session.keyTab();
          await session.waitText('2 selected');
          session.keyEnter();
          await session.waitText('Choosing the project for services');
          await session.waitText('2 projects');
          session.keyEnter();
          await session.waitText('Choosing the project for web');
          await session.waitText('2 projects');
          session.keyCtrlC();
          const result = await session.waitFinish();

          expect(result.exitCode).not.toBe(0);
          expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
        },
        TIMEOUT,
      );

      it(
        'fails without writing when the user cancels the monorepo folder picker',
        async () => {
          await signInToServer();

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('Choose the project folders');
          session.keyCtrlC();
          const result = await session.waitFinish();

          expect(result.exitCode).not.toBe(0);
          expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
        },
        TIMEOUT,
      );

      it(
        'marks the folders that are linked, or hold linked folders deeper inside',
        async () => {
          const serverUrl = await signInToServer();
          harness.cwd.writeFile(
            '.sonar-config.json',
            JSON.stringify({
              projects: [
                { serverUrl, projectKey: 'web_project', path: 'web' },
                { serverUrl, projectKey: 'api_project', path: 'services/api' },
              ],
            }),
          );

          const session = harness.runInteractive('link');
          await session.waitText('2 projects deeper');
          await session.waitText('1 project deeper');
          await session.waitText('linked to web_project');
          session.keyDown();
          session.keyRight();
          await session.waitText('linked to api_project');
          session.keyCtrlC();
          const result = await session.waitFinish();

          // A linked folder does not count itself among the projects deeper inside it.
          expect(result.stdout).not.toContain('linked to web_project,');
          expect(result.stdout).not.toContain('linked to api_project,');
        },
        TIMEOUT,
      );

      it(
        'links the repository root when it is the folder ticked',
        async () => {
          const serverUrl = await signInToServer();

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('Choose the project folders');
          await session.waitText('web');
          session.keyTab();
          await session.waitText('1 selected');
          session.keyEnter();
          await session.waitText('Choose a project');
          await session.waitText('2 projects');
          session.keyEnter();
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
            project: { serverUrl, projectKey: 'alpha', path: '.' },
          });
        },
        TIMEOUT,
      );

      it(
        'adds a single ticked folder to the existing link, turning the file into a projects array',
        async () => {
          const serverUrl = await signInToServer();
          const web = { serverUrl, projectKey: 'beta', path: 'web' };
          harness.cwd.writeFile('.sonar-config.json', JSON.stringify({ project: web }));

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('linked to beta');
          session.keyTab();
          await session.waitText('1 selected');
          session.keyEnter();
          await session.waitText('Choose a project');
          await session.waitText('2 projects');
          session.keyEnter();
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain('(monorepo mapping)');
          expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
            projects: [web, { serverUrl, projectKey: 'alpha', path: '.' }],
          });
        },
        TIMEOUT,
      );

      it(
        'asks before relinking a ticked folder that is already linked, and keeps it on no',
        async () => {
          const serverUrl = await signInToServer();
          const config = { project: { serverUrl, projectKey: 'beta', path: 'web' } };
          harness.cwd.writeFile('.sonar-config.json', JSON.stringify(config));

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('linked to beta');
          session.keyDown();
          session.keyDown();
          session.keyTab();
          await session.waitText('1 selected');
          session.keyEnter();
          await session.waitText('is already linked to project beta');
          await session.decline('Link it to another project instead?');
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual(config);
        },
        TIMEOUT,
      );

      it(
        'fails without writing when the user cancels the folder picker',
        async () => {
          await signInToServer();

          const session = harness.runInteractive('link');
          await chooseFolders(session);
          await session.waitText('Choose the project folders');
          session.keyCtrlC();
          const result = await session.waitFinish();

          expect(result.exitCode).not.toBe(0);
          expect(result.stdout + result.stderr).not.toContain('Choose a project');
          expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
        },
        TIMEOUT,
      );

      it(
        'links the repository root by default, without the tree, replacing a lone link',
        async () => {
          const serverUrl = await signInToServer();
          harness.cwd.writeFile(
            '.sonar-config.json',
            JSON.stringify({ project: { serverUrl, projectKey: 'beta', path: 'web' } }),
          );

          const session = harness.runInteractive('link');
          await session.accept('Choose the folder to link');
          await session.waitText('Choose a project');
          await session.waitText('2 projects');
          session.keyEnter();
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(result.stdout).not.toContain('Choose the project folders');
          expect(result.stdout + result.stderr).toContain('Removed the other mappings');
          expect(harness.cwd.file('.sonar-config.json').asJson()).toEqual({
            project: { serverUrl, projectKey: 'alpha', path: '.' },
          });
        },
        TIMEOUT,
      );
    });
  });
});
