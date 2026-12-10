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
import { initGitRepo } from '../hook/git-test-helpers.ts';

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
  });
  it.each(['--path api', '--root api', '--path', '--root'])(
    'rejects removed %s before sign-in with a remediation hint',
    async (option) => {
      const result = await harness.run(`init ${option} --non-interactive`);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(
        'Name the folders instead: sonar init services/api services/web.',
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
  it.each(['', '--link'])(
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
  it.each(['', '--link'])(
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
  it.each(['', '--monorepo'])('rejects --bind with an explicit folder key %s', async (mode) => {
    const result = await harness.run(`init api=api-key ${mode} --bind --non-interactive`);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('--link, --bind cannot be combined');
    expect(result.stderr).toContain('drop --bind');
  });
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
    expect(server.getRecordedRequests().some(({ method }) => method === 'POST')).toBe(false);
    expect(JSON.parse(harness.cwd.file('.sonar-config.json').asText()).project).toMatchObject({
      path: 'api',
      projectKey: 'api-key',
    });
  });
});
