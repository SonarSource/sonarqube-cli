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

// Integration tests for the guidance `sonar init` prints while it runs.

import { basename } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';
import { initGitRepo } from '../hook/git-test-helpers.ts';

const TOKEN = 'init-token';
const ORG = 'my-org';
const TIMEOUT = { timeout: 30000 };
const INTEGRATE_PROMPT = 'Set up your coding agents';

describe('sonar init: guidance during the run', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: '1' });
    initGitRepo(harness.cwd.path);
  });

  afterEach(async () => {
    await harness.dispose();
  });

  function mapProject(serverUrl: string, organization?: string) {
    harness.cwd.writeFile(
      '.sonar-config.json',
      JSON.stringify({ project: { projectKey: 'mapped', serverUrl, organization, path: '.' } }),
    );
  }

  /** A Cloud server whose organization already maps `mapped`; `signedIn: false` leaves the login to the run. */
  async function startCloud(signedIn = true) {
    const server = await harness
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken(TOKEN)
      .withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }])
      .withProject('mapped')
      .start();
    if (signedIn) harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
    mapProject(server.recordedAuthServerUrl(), ORG);
    return server;
  }

  async function runInteractively() {
    const session = harness.runInteractive('init');
    await session.decline(INTEGRATE_PROMPT);
    return session.waitFinish();
  }

  it(
    'starts a second run with the steps that are already done, and marks them',
    async () => {
      await startCloud();

      const result = await runInteractively();

      expect(result.exitCode).toBe(0);
      const lines = result.stdout.split('\n').map((line) => line.trim());
      const first = lines.find((line) => line.startsWith('Setting up'));
      expect(first).toBe(
        `Setting up ${basename(harness.cwd.path)}. Sign in and organization are already done.`,
      );
      for (const line of [
        'Sign in',
        '✓  Signed in as fake-user@example.com (already)',
        'Organization',
        `✓  Organization: ${ORG} (already)`,
        'Project',
      ]) {
        expect(lines).toContain(line);
      }
      expect(lines.indexOf('Sign in')).toBeGreaterThan(lines.indexOf(first ?? ''));
      expect(lines.indexOf('Project')).toBeGreaterThan(lines.indexOf('Organization'));
    },
    TIMEOUT,
  );

  it(
    'leaves out the organization on SonarQube Server',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject('mapped')
        .start();
      harness.withAuth(server.baseUrl(), TOKEN);
      mapProject(server.baseUrl());

      const result = await runInteractively();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        `Setting up ${basename(harness.cwd.path)}. Sign in is already done.`,
      );
      expect(result.stdout).toContain('✓  Signed in as fake-user@example.com (already)');
      expect(result.stdout).not.toContain('Organization');
    },
    TIMEOUT,
  );

  it(
    'lists the steps right after a fresh sign-in, and shows the answers without (already)',
    async () => {
      const server = await startCloud(false);
      harness.cwd.writeFile(
        'sonar-project.properties',
        `sonar.host.url=${server.recordedAuthServerUrl()}\n`,
      );

      const session = harness.runInteractive('init', { browserToken: TOKEN });
      await session.decline(INTEGRATE_PROMPT);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      const text = result.stdout;
      const steps = 'sign in, organization, project, coding agents, analysis';
      expect(text).toContain(`Setting up ${basename(harness.cwd.path)} in 5 steps: ${steps}.`);
      expect(text).toContain('✓  Signed in as fake-user@example.com');
      expect(text).toContain(`✓  Organization: ${ORG}`);
      expect(text).not.toContain('(already)');
      // The server came from a project file, so nobody was asked where to connect.
      expect(text).not.toContain('Where would you like to connect?');
      expect(text.indexOf('in 5 steps')).toBeLessThan(text.indexOf('Signed in as'));
    },
    TIMEOUT,
  );

  it(
    'lists four steps without an organization after a fresh sign-in to SonarQube Server',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject('mapped')
        .start();
      mapProject(server.baseUrl());
      harness.cwd.writeFile('sonar-project.properties', `sonar.host.url=${server.baseUrl()}\n`);

      const session = harness.runInteractive('init', { browserToken: TOKEN });
      await session.waitText('Connect to:');
      session.write('y');
      await session.decline(INTEGRATE_PROMPT);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        `Setting up ${basename(harness.cwd.path)} in 4 steps: sign in, project, coding agents, analysis.`,
      );
      expect(result.stdout).toContain('✓  Signed in as fake-user@example.com');
      expect(result.stdout).not.toContain('(already)');
      expect(result.stdout).not.toContain('Organization');
    },
    TIMEOUT,
  );

  it.each(['init --non-interactive', 'init --dry-run'])(
    'prints no overview, headers or answers for: %s',
    async (command) => {
      await startCloud();

      const result = await harness.run(command);

      expect(result.exitCode).toBe(0);
      for (const guidance of ['Setting up', 'Signed in as', 'Organization:', '(already)']) {
        expect(result.stdout).not.toContain(guidance);
      }
    },
    TIMEOUT,
  );
});
