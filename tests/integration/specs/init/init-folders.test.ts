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

import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { generateProjectProposal } from '@/commands/init/key-proposal.ts';

import {
  readInitExecutedEvents,
  readProjectInitEvents,
} from '../../../_common/telemetry-helpers.ts';
import { TestHarness } from '../../harness';
import { git, initGitRepo } from '../hook/git-test-helpers.ts';

describe('init folder arguments', () => {
  let harness: TestHarness;
  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });
    initGitRepo(harness.cwd.path);
    harness.cwd.writeFile('api/.keep', '');
    harness.cwd.writeFile('web/.keep', '');
  });
  afterEach(async () => harness.dispose());

  it('shows folder usage without the removed options', async () => {
    const result = await harness.run('init --help');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('init [folder...] [options]');
    expect(result.stdout).not.toContain('--path');
    expect(result.stdout).not.toContain('--root');
    expect(result.stdout).not.toContain('--monorepo');
  });
  it.each(['--path api', '--root api', '--path', '--root', '--monorepo'])(
    'rejects removed %s before sign-in with a remediation hint',
    async (option) => {
      const result = await harness.run(`init ${option} --non-interactive`);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(
        'Name the folders instead: sonar init services/api services/web',
      );
      expect(result.stdout + result.stderr).not.toContain('Sign in');
    },
  );
  it('rejects missing folders before sign-in', async () => {
    const result = await harness.run('init absent --non-interactive');
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("Folder 'absent' does not exist.");
  });
  it('says a file is not a folder', async () => {
    harness.cwd.writeFile('notes.txt', '');
    const result = await harness.run('init notes.txt --non-interactive');
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("'notes.txt' is a file, not a folder.");
  });
  it('warns when the --link key is also the name of a folder', async () => {
    const result = await harness.run('init --link api --non-interactive');
    expect(result.stderr).toContain("--link 'api' is read as a project key");
    expect(result.stderr).toContain('sonar init api --link');
  });
  it('does not warn when a folder argument is named', async () => {
    const result = await harness.run('init web --link api --non-interactive');
    expect(result.stderr).not.toContain('is read as a project key');
  });
  it('rejects two ways to name the project before sign-in', async () => {
    const result = await harness.run('init api=api-key --link other --non-interactive');
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      'Name the project once: either <folder>=<key> or --link <key>.',
    );
  });
  it.each(['', '--link', '--bind'])(
    'never creates an explicitly named missing project %s',
    async (option) => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('folder-test-token')
        .withOrganizations([{ key: 'my-org', name: 'My org' }])
        .start();
      harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
      const result = await harness.run(`init api=missing ${option} --non-interactive`);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('Project missing not found.');
      expect(result.stderr).toContain(
        'Check the key, or name the folder without a key to create a project.',
      );
      expect(server.getRecordedRequests().some(({ method }) => method === 'POST')).toBe(false);
      expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
    },
  );
  it.each(['', '--link', '--bind'])(
    'links one explicit existing project without a folder picker %s',
    async (option) => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('folder-test-token')
        .withOrganizations([{ key: 'my-org', name: 'My org' }])
        .withProject('api-key')
        .start();
      harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
      const session = harness.runInteractive(`init api=api-key ${option}`);
      await session.decline('Set up your coding agents');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('Choose the folder');
      expect(JSON.parse(harness.cwd.file('.sonar-config.json').asText()).project).toMatchObject({
        path: 'api',
        projectKey: 'api-key',
      });
      expect(server.getRecordedRequests().some(({ method }) => method === 'POST')).toBe(false);
    },
  );
  it('rejects a single --link key for several folders before sign-in', async () => {
    const result = await harness.run('init api web --link chosen --non-interactive');
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      '--link <key> names one project, but several folders are given.',
    );
    expect(result.stderr).toContain("Name each folder's project: sonar init <folder>=<key> ...");
  });
  it.each(['', '--link', '--bind'])(
    'keeps other folders when an explicit project is missing %s',
    async (option) => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('folder-test-token')
        .withOrganizations([{ key: 'my-org', name: 'My org' }])
        .withProject('api-key')
        .start();
      harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
      const result = await harness.run(`init api=api-key web=missing ${option} --non-interactive`);
      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('web: Project missing not found.');
      expect(result.stdout + result.stderr).toContain(
        'Check the key, or name the folder without a key to create a project.',
      );
      expect(server.getRecordedRequests().some(({ method }) => method === 'POST')).toBe(false);
      expect(harness.cwd.file('.sonar-config.json').asJson()).toMatchObject({
        project: { path: 'api', projectKey: 'api-key' },
      });
    },
  );
  it('changes nothing with --bind when several folders cannot be bound', async () => {
    const keyFor = (path: string) =>
      generateProjectProposal(join(harness.cwd.path, path), undefined, 'my-org').projectKey;
    const server = await harness
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('folder-test-token')
      .withOrganizations([{ key: 'my-org', name: 'My org' }])
      .withProject(keyFor('api'))
      .start();
    harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
    const result = await harness.run('init api web --bind --non-interactive');
    expect(result.stdout + result.stderr).toContain('--bind is unavailable');
    expect(result.stdout + result.stderr).toContain('Nothing was created.');
    expect(server.getRecordedRequests().some(({ method }) => method === 'POST')).toBe(false);
    expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
  });
  it.each(['0', '1'])(
    'links existing generated projects and binds missing ones without asking with --bind (TTY=%s)',
    async (tty) => {
      harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: tty });
      const keyFor = (path: string) =>
        generateProjectProposal(
          join(harness.cwd.path, path),
          'https://github.com/example/repository.git',
          'my-org',
        ).projectKey;
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('folder-test-token')
        .withOrganizations([
          { key: 'my-org', name: 'My org', alm: { key: 'github' }, actions: { admin: true } },
        ])
        .withDopRepositories('my-org', [
          { id: 'repo-1', name: 'repository', slug: 'example/repository' },
        ])
        .withProject(keyFor('api'))
        .start();
      harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
      git(
        ['remote', 'add', 'origin', 'https://github.com/example/repository.git'],
        harness.cwd.path,
      );
      const result =
        tty === '0'
          ? await harness.run('init api web --bind --non-interactive')
          : await (async () => {
              const session = harness.runInteractive('init api web --bind');
              await session.decline('Set up your coding agents');
              return session.waitFinish();
            })();
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('Link this directory to it?');
      expect(result.stdout).not.toContain('Bind the 1 new');
      expect(result.stdout + result.stderr).toContain(
        `--bind did not create a project for api: '${keyFor('api')}' already exists`,
      );
      expect(result.stdout + result.stderr).not.toContain(
        '--bind did not create a project for web',
      );
      expect(harness.cwd.file('.sonar-config.json').asJson()).toMatchObject({
        projects: [
          { path: 'web', projectKey: keyFor('web') },
          { path: 'api', projectKey: keyFor('api') },
        ],
      });
    },
  );
  it('rejects a folder given as the --link key with a hint', async () => {
    const result = await harness.run('init --link api/web --non-interactive');
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('--link takes a project key, not a folder');
    expect(result.stderr).toContain('sonar init <folder> --link');
  });
  it('preserves conflicting --link and --bind options with an explicit folder key', async () => {
    const result = await harness.run('init api=api-key --link --bind --non-interactive');
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('--link, --bind cannot be combined');
  });
  it.skipIf(process.platform === 'win32')(
    'links the exact quoted folder with a trailing space',
    async () => {
      harness.cwd.writeFile('api /.keep', '');
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('folder-test-token')
        .withOrganizations([{ key: 'my-org', name: 'My org' }])
        .withProject('api-key')
        .start();
      harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
      const result = await harness.run('init "api "=api-key --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(harness.cwd.file('.sonar-config.json').asText()).project).toMatchObject({
        path: 'api ',
        projectKey: 'api-key',
      });
    },
  );
  it('links several folders without --monorepo and never creates a missing explicit key', async () => {
    const server = await harness
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('folder-test-token')
      .withOrganizations([{ key: 'my-org', name: 'My org' }])
      .withProject('api-key')
      .start();
    harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
    const result = await harness.run('init api=api-key web=missing --bind --non-interactive');
    expect(result.stdout + result.stderr).toContain('web: Project missing not found.');
    expect(result.stdout).toContain('Monorepo onboarding summary:');
    expect(result.stdout).toContain('1 SonarQube project: 1 linked');
    expect(result.stdout.trimEnd().split('\n').at(-1)).toContain(
      'Setup incomplete. 1 of 2 folders set up.',
    );
    expect(server.getRecordedRequests().some(({ method }) => method === 'POST')).toBe(false);
    expect(JSON.parse(harness.cwd.file('.sonar-config.json').asText()).project).toMatchObject({
      path: 'api',
      projectKey: 'api-key',
    });
  });
  it('ends several folders on SonarQube Cloud with the closing blocks, in order', async () => {
    const server = await harness
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('folder-test-token')
      .withOrganizations([{ key: 'my-org', name: 'My org' }])
      .withProject('api-key')
      .withProject('web-key')
      .start();
    harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
    const result = await harness.run('init api=api-key web=web-key --non-interactive');
    expect(result.exitCode).toBe(0);
    const blocks = [
      'Monorepo onboarding summary:',
      'Analysis',
      'Monorepo projects are analyzed in CI.',
      'Summary',
      '2 SonarQube projects: 2 linked',
      'Saved .sonar-config.json (2 folders)',
      `Projects: ${server.recordedAuthServerUrl()}/organizations/my-org/projects`,
      "What's next",
      'Commit .sonar-config.json.',
      'Add SonarQube analysis for each folder to your CI: https://docs.sonarsource.com/sonarqube-cloud/advanced-setup/monorepo-support',
      'Setup complete. 2 SonarQube projects.',
    ];
    const positions = blocks.map((block) => result.stdout.indexOf(block));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });
  it.each([
    ['pnpm-workspace.yaml', 'packages: [api, web]'],
    ['lerna.json', '{}'],
    ['nx.json', '{}'],
    ['turbo.json', '{}'],
    ['rush.json', '{}'],
    ['go.work', 'go 1.24'],
    ['package.json', '{"workspaces": ["api", "web"]}'],
    ['Cargo.toml', '[workspace]\nmembers = ["api", "web"]'],
    ['none', ''],
    ['pom.xml', '<modules><module>api</module></modules>'],
    ['settings.gradle', "include 'api', 'web'"],
    ['package.json', '{}'],
    ['Cargo.toml', '[package]\nname = "example"'],
  ])(
    'keeps one noninteractive project and only hints for workspace marker %s %s',
    async (name, content) => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('folder-test-token')
        .withOrganizations([
          { key: 'my-org', name: 'My org', alm: { key: 'github' }, actions: { admin: true } },
        ])
        .withDopRepositories('my-org', [
          { id: 'repo-1', name: 'repository', slug: 'example/repository' },
        ])
        .start();
      harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
      git(
        ['remote', 'add', 'origin', 'https://github.com/example/repository.git'],
        harness.cwd.path,
      );
      if (name !== 'none') harness.cwd.writeFile(name, content);
      const result = await harness.run('init --non-interactive');
      expect(result.exitCode).toBe(0);
      const config = harness.cwd.file('.sonar-config.json').asJson() as {
        project?: { path: string };
        projects?: unknown[];
      };
      expect(config.project?.path).toBe('.');
      expect(config.projects).toBeUndefined();
      const output = result.stdout + result.stderr;
      expect(output).not.toContain('Choose the project folders');
      const expected =
        [
          'pnpm-workspace.yaml',
          'lerna.json',
          'nx.json',
          'turbo.json',
          'rush.json',
          'go.work',
        ].includes(name) ||
        content.includes('workspaces') ||
        content.includes('[workspace]');
      expect(
        output.includes(
          'This repo may have several projects. Name the folders: sonar init services/api services/web',
        ),
      ).toBe(expected);
    },
  );
  it.each([
    [1, false],
    [2, false],
    [1, true],
  ] as const)(
    'sets up %s selected folders from the Cloud project prompt (nested=%s)',
    async (count, nested) => {
      harness.state().withTelemetryEnabled();
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('folder-test-token')
        .withOrganizations([
          { key: 'my-org', name: 'My org', alm: { key: 'github' }, actions: { admin: true } },
        ])
        .withDopRepositories('my-org', [
          { id: 'repo-1', name: 'repository', slug: 'example/repository' },
        ])
        .start();
      harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
      git(
        ['remote', 'add', 'origin', 'https://github.com/example/repository.git'],
        harness.cwd.path,
      );
      const session = harness.runInteractive('init', {
        cwd: nested ? `${harness.cwd.path}/api` : harness.cwd.path,
      });
      await session.waitText('Set up several projects in this repo');
      session.keyDown();
      session.keyEnter();
      await session.waitText('Choose the project folders');
      expect(session.output()).not.toContain('1 selected');
      for (const [index, name] of ['api', 'web'].slice(0, count).entries()) {
        session.write(name);
        await session.waitText('1 match');
        session.keyTab();
        await session.waitText(`${index + 1} selected`);
        session.write('\x7f'.repeat(name.length));
      }
      session.keyEnter();
      if (count > 1) await session.accept('Bind the 2 new projects');
      await session.decline('Set up your coding agents');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      const config = harness.cwd.file('.sonar-config.json').asJson() as {
        project?: { path: string };
        projects?: { path: string }[];
      };
      expect(
        count === 1 ? [config.project?.path] : config.projects?.map(({ path }) => path),
      ).toEqual(['api', 'web'].slice(0, count));
      expect(
        readInitExecutedEvents(harness.sonarUserHome.path).at(-1)?.event_payload.is_monorepo,
      ).toBe(count > 1);
    },
  );
  it('records no bound project when the folder picker is left after choosing several projects', async () => {
    harness.state().withTelemetryEnabled();
    const server = await harness
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('folder-test-token')
      .withOrganizations([
        { key: 'my-org', name: 'My org', alm: { key: 'github' }, actions: { admin: true } },
      ])
      .withDopRepositories('my-org', [
        { id: 'repo-1', name: 'repository', slug: 'example/repository' },
      ])
      .start();
    harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
    git(['remote', 'add', 'origin', 'https://github.com/example/repository.git'], harness.cwd.path);
    const session = harness.runInteractive('init');
    await session.waitText('Set up several projects in this repo');
    session.keyDown();
    session.keyEnter();
    await session.waitText('Choose the project folders');
    session.keyCtrlC();
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(1);
    expect(readInitExecutedEvents(harness.sonarUserHome.path).at(-1)?.event_payload).toMatchObject({
      stopped_at: 'detect',
    });
    expect(readProjectInitEvents(harness.sonarUserHome.path)).toEqual([]);
  });
  it('does not offer several projects when a folder argument names the folder', async () => {
    const server = await harness
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('folder-test-token')
      .withOrganizations([
        { key: 'my-org', name: 'My org', alm: { key: 'github' }, actions: { admin: true } },
      ])
      .withDopRepositories('my-org', [
        { id: 'repo-1', name: 'repository', slug: 'example/repository' },
      ])
      .start();
    harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
    git(['remote', 'add', 'origin', 'https://github.com/example/repository.git'], harness.cwd.path);
    const session = harness.runInteractive('init api');
    await session.waitText("Don't create a project");
    expect(session.output()).not.toContain('Set up several projects in this repo');
    session.keyEnter();
    await session.decline('Set up your coding agents');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(result.stdout + result.stderr).not.toContain('Choose the project folders');
    const config = harness.cwd.file('.sonar-config.json').asJson() as {
      project?: { path: string };
    };
    expect(config.project?.path).toBe('api');
  });
  it('records a several-folder run that fails before sign-in as a monorepo run', async () => {
    harness.state().withTelemetryEnabled();
    const result = await harness.run('init api web --link my-key --non-interactive');
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      '--link <key> names one project, but several folders are given.',
    );
    expect(readInitExecutedEvents(harness.sonarUserHome.path).at(-1)?.event_payload).toMatchObject({
      is_monorepo: true,
    });
  });
  it.each([
    ['0', 'api web'],
    ['1', 'api web'],
    ['0', ''],
    ['1', ''],
  ])('reuses recorded folders with %s TTY and "%s" folder arguments', async (tty, folders) => {
    harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: tty });
    const server = await harness
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('folder-test-token')
      .withOrganizations([{ key: 'my-org', name: 'My org' }])
      .withProject('api-key')
      .withProject('web-key')
      .start();
    harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
    const projects = ['api', 'web'].map((path) => ({
      path,
      projectKey: `${path}-key`,
      serverUrl: server.recordedAuthServerUrl(),
      organization: 'my-org',
    }));
    harness.cwd.writeFile('.sonar-config.json', JSON.stringify({ projects }));
    harness.cwd.writeFile('pnpm-workspace.yaml', 'packages: [api, web]');
    const before = harness.cwd.file('.sonar-config.json').asText();
    const result = await harness.run(`init ${folders} --link --non-interactive`);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      folders ? 'Already configured (2):' : 'Already set up. Nothing changed.',
    );
    expect(result.stdout + result.stderr).not.toContain('Choose a project');
    expect(result.stdout + result.stderr).not.toContain('Link it to another project');
    expect(result.stdout + result.stderr).not.toContain('This repo may have several projects');
    expect(harness.cwd.file('.sonar-config.json').asText()).toBe(before);
    expect(server.getRecordedRequests().some(({ method }) => method === 'POST')).toBe(false);
  });
  describe('workspace hint', () => {
    const HINT = 'This repo may have several projects';
    beforeEach(async () => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('folder-test-token')
        .withOrganizations([
          { key: 'my-org', name: 'My org', alm: { key: 'github' }, actions: { admin: true } },
        ])
        .withDopRepositories('my-org', [
          { id: 'repo-1', name: 'repository', slug: 'example/repository' },
        ])
        .start();
      harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
      git(
        ['remote', 'add', 'origin', 'https://github.com/example/repository.git'],
        harness.cwd.path,
      );
      harness.cwd.writeFile('pnpm-workspace.yaml', 'packages: [api, web]');
    });

    it('is not shown when a folder argument names the folder', async () => {
      const result = await harness.run('init api --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain(HINT);
    });

    it('is not shown in interactive mode, which offers the folders itself', async () => {
      const session = harness.runInteractive('init');
      await session.waitText('Set up several projects in this repo');
      session.keyEnter();
      await session.decline('Set up your coding agents');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain(HINT);
    });
  });
  it('does not repeat the workspace hint when the repo already has one project set up', async () => {
    const server = await harness
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('folder-test-token')
      .withOrganizations([{ key: 'my-org', name: 'My org' }])
      .withProject('root-key')
      .start();
    harness.withAuth(server.recordedAuthServerUrl(), 'folder-test-token', 'my-org');
    const project = {
      path: '.',
      projectKey: 'root-key',
      serverUrl: server.recordedAuthServerUrl(),
      organization: 'my-org',
    };
    harness.cwd.writeFile('.sonar-config.json', JSON.stringify({ project }));
    harness.cwd.writeFile('pnpm-workspace.yaml', 'packages: [api, web]');
    const before = harness.cwd.file('.sonar-config.json').asText();
    const result = await harness.run('init --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Already set up. Nothing changed.');
    expect(result.stdout + result.stderr).not.toContain('This repo may have several projects');
    expect(harness.cwd.file('.sonar-config.json').asText()).toBe(before);
  });
});
