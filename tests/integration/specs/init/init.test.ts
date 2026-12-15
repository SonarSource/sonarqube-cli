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

// Integration tests for `sonar init`

import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { generateProjectProposal } from '@/commands/init/key-proposal.ts';

import { readInitExecutedEvents } from '../../../_common/telemetry-helpers.ts';
import type { FakeSonarQubeServer, FakeSonarQubeServerBuilder } from '../../harness';
import { TestHarness } from '../../harness';
import { git, initGitRepo } from '../hook/git-test-helpers.ts';

const TOKEN = 'init-token';
const ORG = 'my-org';
const GITHUB_REMOTE = 'https://github.com/example/repository.git';
const AZURE_REMOTE = 'https://dev.azure.com/example/project/_git/repository';
const GITLAB_REMOTE = 'https://gitlab.com/example/repository.git';
const TIMEOUT = { timeout: 30000 };
const INTEGRATE_PROMPT = 'Set up your coding agents';
const SELECT_PROMPT = 'Select an organization';

describe('sonar init', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  async function signInToCloud(configure: (server: ReturnType<typeof newCloudServer>) => void) {
    const builder = newCloudServer();
    configure(builder);
    const server = await builder.start();
    harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
    return server.recordedAuthServerUrl();
  }

  function writeSonarConfig(serverUrl: string, path = '.') {
    harness.cwd.writeFile(
      '.sonar-config.json',
      JSON.stringify({ project: { projectKey: 'mapped', serverUrl, organization: ORG, path } }),
    );
  }

  function newCloudServer() {
    return harness
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken(TOKEN)
      .withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }]);
  }

  function withRemote(url: string) {
    initGitRepo(harness.cwd.path);
    git(['remote', 'add', 'origin', url], harness.cwd.path);
  }

  const NO_PROJECT = 'No SonarQube project exists for this directory yet.';

  function withImportableRepo(alm: string, slug: string) {
    return (server: ReturnType<typeof newCloudServer>) =>
      server
        .withOrganizations([{ key: ORG, name: ORG, alm: { key: alm }, actions: { admin: true } }])
        .withDopRepositories(ORG, [{ id: 'repo-1', name: 'repository', slug }]);
  }

  it.each(['eligible', 'ineligible', 'unknown'] as const)(
    'shows final blocks for autoscan eligibility %s',
    async (eligibility) => {
      const success = eligibility === 'eligible';
      await signInToCloud((server) => {
        withImportableRepo('github', 'example/repository')(server);
        if (eligibility === 'ineligible')
          server.withAutoscanEligibilityError(200, JSON.stringify({ eligible: false }));
        if (eligibility === 'unknown') server.withAutoscanEligibilityError(503);
      });
      withRemote(GITHUB_REMOTE);
      const result = await harness.run('init --bind --non-interactive');
      expect(result.exitCode).toBe(0);
      const analysis = result.stdout.indexOf('\nAnalysis\n');
      const summary = result.stdout.indexOf('\nSummary\n');
      const dashboard = result.stdout.indexOf('Project dashboard:');
      const next = result.stdout.indexOf("[What's next]");
      expect(analysis).toBeGreaterThan(-1);
      expect(summary).toBeGreaterThan(analysis);
      expect(dashboard).toBeGreaterThan(summary);
      expect(next).toBeGreaterThan(dashboard);
      expect(result.stdout).toContain(
        success
          ? 'Automatic analysis started on SonarQube Cloud'
          : eligibility === 'unknown'
            ? 'Could not check whether SonarQube Cloud'
            : 'This project should be analyzed in CI',
      );
      expect(result.stdout.trim().split('\n').at(-1)).toContain(
        success ? 'Setup complete. Results in a few minutes.' : 'Setup complete. Created project',
      );
    },
    TIMEOUT,
  );

  /** Every successful run prints the dashboard link exactly once, after any integrate offer. */
  function expectDashboardBefore(stdout: string, id: string, integrateMarker: string) {
    expect(stdout.match(/Project dashboard:/g)).toHaveLength(1);
    const dashboardAt = stdout.indexOf(
      `Project dashboard: https://sonarcloud.io/project/overview?id=${id}`,
    );
    expect(dashboardAt).toBeGreaterThan(-1);
    const markerAt = stdout.indexOf(integrateMarker);
    expect(markerAt).toBeGreaterThan(-1);
    expect(dashboardAt).toBeGreaterThan(markerAt);
  }

  /** Keeps the repository root, the default, when asked which folder to link. */
  async function chooseRepositoryRoot(session: ReturnType<typeof harness.runInteractive>) {
    await session.waitText('Choose the folder to link');
    session.keyEnter();
  }

  it(
    'fails with a hint when not signed in and non-interactive',
    async () => {
      const result = await harness.run('init --non-interactive');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('Not signed in.');
      expect(result.stdout + result.stderr).toContain("Run 'sonar auth login'");
    },
    TIMEOUT,
  );

  it(
    'rejects a folder that is not a directory',
    async () => {
      await signInToCloud(() => {});

      const result = await harness.run('init does-not-exist');

      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).toContain("Folder 'does-not-exist' does not exist.");
    },
    TIMEOUT,
  );

  it(
    'reports setup as complete when .sonar-config.json already maps a project',
    async () => {
      const serverUrl = await signInToCloud((server) => server.withProject('mapped'));
      initGitRepo(harness.cwd.path);
      writeSonarConfig(serverUrl);

      const result = await harness.run('init');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("linked to the SonarQube project 'mapped'");
      expect(result.stdout).not.toContain("'sonar integrate'");
      expect(result.stdout.match(/Project dashboard:/g)).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    'warns, creates nothing and exits 0 when the linked project does not exist on the remote',
    async () => {
      const serverUrl = await signInToCloud(() => {});
      initGitRepo(harness.cwd.path);
      writeSonarConfig(serverUrl);

      const result = await harness.run('init');

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(
        `.sonar-config.json links 'mapped', but no such project exists in organization ${ORG}.`,
      );
      expect(result.stderr).toContain("Relink with 'sonar link <project key>'");
      expect(result.stderr).toContain("or delete .sonar-config.json, then run 'sonar init' again");
      expect(result.stdout).not.toContain('Already set up. Nothing changed.');
      expect(result.stdout).not.toContain("linked to the SonarQube project 'mapped'");
      expect(result.stdout).not.toContain('Created project');
      expect(result.stdout).not.toContain('Project dashboard:');
    },
    TIMEOUT,
  );

  it(
    'warns separately when the linked project belongs to another organization',
    async () => {
      const serverUrl = await signInToCloud((server) =>
        server.withProject('mapped', (project) => project.withOrganization('other-org')),
      );
      initGitRepo(harness.cwd.path);
      writeSonarConfig(serverUrl);

      const result = await harness.run('init');

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(
        "links 'mapped', which belongs to another organization or is not accessible with this token",
      );
      expect(result.stderr).not.toContain('no such project exists');
      expect(result.stdout).not.toContain('Created project');
    },
    TIMEOUT,
  );

  it(
    'only notes that the link could not be checked when the lookup fails, and still reports setup as complete',
    async () => {
      const serverUrl = await signInToCloud((server) => server.withComponentShowStatus(500));
      initGitRepo(harness.cwd.path);
      writeSonarConfig(serverUrl);

      const result = await harness.run('init');

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain("Could not check whether 'mapped' exists on the remote");
      expect(result.stderr).not.toContain('no such project exists');
      expect(result.stdout).toContain("linked to the SonarQube project 'mapped'");
    },
    TIMEOUT,
  );

  it(
    'does not report setup as complete when .sonar-config.json maps another connection',
    async () => {
      await signInToCloud(() => {});
      initGitRepo(harness.cwd.path);
      writeSonarConfig('https://sq.example.com');

      const result = await harness.run('init');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(NO_PROJECT);
    },
    TIMEOUT,
  );

  it(
    'does not report setup as complete when .sonar-config.json maps an unrelated directory',
    async () => {
      const serverUrl = await signInToCloud(() => {});
      initGitRepo(harness.cwd.path);
      harness.cwd.writeFile('backend/.keep', '');
      harness.cwd.writeFile('frontend/.keep', '');
      writeSonarConfig(serverUrl, 'backend');

      const result = await harness.run('init frontend');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(NO_PROJECT);
    },
    TIMEOUT,
  );

  it(
    'does not report setup as complete when .sonar-config.json maps only a project below the root',
    async () => {
      const serverUrl = await signInToCloud(() => {});
      initGitRepo(harness.cwd.path);
      harness.cwd.writeFile('backend/.keep', '');
      writeSonarConfig(serverUrl, 'backend');

      const result = await harness.run('init');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(NO_PROJECT);
      expect(result.stdout).not.toContain('Already set up. Nothing changed.');
    },
    TIMEOUT,
  );

  it(
    'reports setup as complete when .sonar-config.json maps several projects below the root',
    async () => {
      const serverUrl = await signInToCloud((server) =>
        server.withProject('api-key').withProject('web-key'),
      );
      withRemote('https://github.com/acme/mono.git');
      harness.cwd.writeFile('api/.keep', '');
      harness.cwd.writeFile('web/.keep', '');
      harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          projects: [
            { projectKey: 'api-key', serverUrl, organization: ORG, path: 'api' },
            { projectKey: 'web-key', serverUrl, organization: ORG, path: 'web' },
          ],
        }),
      );

      const result = await harness.run('init');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("'api-key'");
      expect(result.stdout).toContain("'web-key'");
      expect(result.stdout).not.toContain('Created project');
      expect(result.stderr).not.toContain(
        'Could not check whether this repository is already bound',
      );
    },
    TIMEOUT,
  );

  it(
    'reports setup as complete when .sonar-config.json sits in a directory between the folder and the repository root',
    async () => {
      const serverUrl = await signInToCloud((server) => server.withProject('mapped'));
      initGitRepo(harness.cwd.path);
      harness.cwd.writeFile('services/api/.keep', '');
      harness.cwd.writeFile(
        'services/.sonar-config.json',
        JSON.stringify({
          project: { projectKey: 'mapped', serverUrl, organization: ORG, path: '.' },
        }),
      );

      const result = await harness.run('init services/api');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("linked to the SonarQube project 'mapped'");
    },
    TIMEOUT,
  );

  it(
    'does not report setup as complete from sonar-project.properties alone',
    async () => {
      await signInToCloud(() => {});
      initGitRepo(harness.cwd.path);
      harness.cwd.writeFile(
        'sonar-project.properties',
        `sonar.projectKey=local-key\nsonar.organization=${ORG}\n`,
      );

      const result = await harness.run('init');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(NO_PROJECT);
      expect(result.stdout).not.toContain('Already set up. Nothing changed.');
    },
    TIMEOUT,
  );

  it(
    'continues with a note when the binding lookup cannot tell',
    async () => {
      await signInToCloud((server) =>
        withImportableRepo('github', 'example/repository')(server.withProjectBindingsStatus(500)),
      );
      withRemote(GITHUB_REMOTE);

      const result = await harness.run('init');

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('Could not check whether this repository is already bound');
      expect(result.stdout).toContain('Created project');
      expect(result.stdout.match(/Organization: /g)).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    'resolves the repository remote from a subdirectory given as an argument',
    async () => {
      await signInToCloud((server) =>
        server.withProject('bound_project').withGitRemoteBinding(GITHUB_REMOTE, 'bound_project'),
      );
      withRemote(GITHUB_REMOTE);
      harness.cwd.writeFile('packages/app/.keep', '');

      const result = await harness.run('init packages/app');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Linked this directory to project 'bound_project'");
    },
    TIMEOUT,
  );

  it(
    'finds the bound project for a remote that embeds credentials, without printing them',
    async () => {
      await signInToCloud((server) =>
        server.withProject('bound_project').withGitRemoteBinding(GITHUB_REMOTE, 'bound_project'),
      );
      withRemote('https://user:secret-token@github.com/example/repository.git');

      const result = await harness.run('init');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('bound_project');
      expect(result.stdout + result.stderr).not.toContain('secret-token');
    },
    TIMEOUT,
  );

  it(
    'does not select link-existing from a project key in local scanner config alone',
    async () => {
      await signInToCloud(() => {});
      withRemote('https://gitlab.example.com/example/repository.git');
      harness.cwd.writeFile(
        'sonar-project.properties',
        `sonar.projectKey=local_only\nsonar.organization=${ORG}\n`,
      );

      const result = await harness.run('init');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(NO_PROJECT);
      expect(result.stderr).not.toContain('local_only');
    },
    TIMEOUT,
  );

  it(
    'links the project bound to the repository when it cannot ask, creating no second one',
    async () => {
      const server = await newCloudServer()
        .withProject('bound_project')
        .withGitRemoteBinding(GITHUB_REMOTE, 'bound_project')
        .start();
      harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
      withRemote(GITHUB_REMOTE);

      const result = await harness.run('init');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Linked this directory to project 'bound_project'");
      expect(harness.cwd.file('.sonar-config.json').asText()).toContain('bound_project');
      expect(
        server.getRecordedRequests().some((r) => r.path.startsWith('/api/alm_integration/')),
      ).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'asks for an existing project without a git remote, creating nothing',
    async () => {
      const server = await newCloudServer().start();
      harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);

      const result = await harness.run('init');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(NO_PROJECT);
      expect(result.stderr).toContain("Run 'sonar init' again with --link <key>.");
      expect(server.getRecordedRequests().some((r) => r.path === '/api/projects/create')).toBe(
        false,
      );
    },
    TIMEOUT,
  );

  it(
    'creates a bound project when no project exists and nothing can be asked',
    async () => {
      await signInToCloud(withImportableRepo('github', 'example/repository'));
      withRemote(GITHUB_REMOTE);

      const result = await harness.run('init --non-interactive');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Created project');
      expect(harness.cwd.file('.sonar-config.json').asText()).toContain('"projectKey"');
    },
    TIMEOUT,
  );

  it(
    'fails with the authorization link when binding without a terminal needs the organization linked first',
    async () => {
      const server = await newCloudServer()
        .withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }])
        .start();
      harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
      withRemote(GITHUB_REMOTE);

      const result = await harness.run('init --non-interactive');

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        `Organization '${ORG}' is not linked to your DevOps platform`,
      );
      expect(server.getRecordedRequests().some((r) => r.path === '/api/projects/create')).toBe(
        false,
      );
      expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'leaves --bind out of the options it lists when the remote cannot be bound',
    async () => {
      await signInToCloud(() => {});
      withRemote('https://gitlab.example.com/example/repository.git');

      const result = await harness.run('init --non-interactive');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("Run 'sonar init' again with --link <key>.");
      expect(result.stderr).not.toContain('--bind');
    },
    TIMEOUT,
  );

  it(
    'fails and suggests sonar auth org when the repository belongs to another organization',
    async () => {
      await signInToCloud((server) => server.withGitRemoteBoundInOtherOrg(GITHUB_REMOTE));
      withRemote(GITHUB_REMOTE);

      const result = await harness.run('init');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain(`another organization than ${ORG}`);
      expect(result.stdout + result.stderr).toContain("'sonar auth org'");
      expect(result.stdout).not.toContain('Selected path');
    },
    TIMEOUT,
  );

  it(
    'names the bound organization when .sonar-config.json records another one',
    async () => {
      const serverUrl = await signInToCloud((server) =>
        server.withGitRemoteBoundInOtherOrg(GITHUB_REMOTE),
      );
      withRemote(GITHUB_REMOTE);
      harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          project: { projectKey: 'mapped', serverUrl, organization: 'their-org', path: '.' },
        }),
      );

      const result = await harness.run('init');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain(
        `organization 'their-org', but you are connected to '${ORG}'`,
      );
      expect(result.stdout + result.stderr).toContain("'sonar auth org their-org'");
    },
    TIMEOUT,
  );

  it(
    'does not echo a recorded organization that is not a plain key into the sonar auth org hint',
    async () => {
      const serverUrl = await signInToCloud((server) =>
        server.withGitRemoteBoundInOtherOrg(GITHUB_REMOTE),
      );
      withRemote(GITHUB_REMOTE);
      harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          project: {
            projectKey: 'mapped',
            serverUrl,
            organization: 'x; sh ./payload.sh #',
            path: '.',
          },
        }),
      );

      const result = await harness.run('init');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain(`another organization than ${ORG}`);
      expect(result.stdout + result.stderr).toContain("'sonar auth org'");
      expect(result.stdout + result.stderr).not.toContain('payload.sh');
    },
    TIMEOUT,
  );

  describe('organization creation for an account without organizations', () => {
    const CREATE_PROMPT = 'Create an organization now?';
    const NEW_ORG = 'brand-new-org';

    async function startOrglessServer(
      configure: (server: FakeSonarQubeServerBuilder) => void = () => {},
    ) {
      harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
      const builder = newCloudServer().withOrganizations([]);
      configure(builder);
      return builder.start();
    }

    /** Lets the login find the server without asking; `init` itself ignores local config. */
    function pointAtServer(server: FakeSonarQubeServer) {
      harness.cwd.writeFile(
        'sonar-project.properties',
        `sonar.host.url=${server.recordedAuthServerUrl()}\n`,
      );
    }

    function calls(server: FakeSonarQubeServer, method: string, path: string) {
      return server.getRecordedRequests().filter((r) => r.method === method && r.path === path);
    }

    async function nameTheOrganization(session: ReturnType<typeof harness.runInteractive>) {
      await session.waitText('Organization name');
      session.write('Brand New Org');
      session.keyEnter();
    }

    it(
      'ends on how to create an organization when the user declines',
      async () => {
        const server = await startOrglessServer();
        pointAtServer(server);

        const session = harness.runInteractive('init', { browserToken: TOKEN });
        await session.decline(CREATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('An organization holds your projects');
        expect(result.stdout).toContain("What's next");
        // The region of the server that was signed in to; the harness maps every region onto the fake server.
        expect(result.stdout).toContain(
          `Create or join an organization, then run 'sonar init' again: ${server.baseUrl()}/create-organization`,
        );
        expect(result.stdout).toContain('Run sonar integrate for secrets scanning');
        expect(result.stdout).not.toContain(INTEGRATE_PROMPT);
        expect(result.stdout.trimEnd().split('\n').at(-1)).toContain(
          'Setup stopped at Organization.',
        );
        expect(calls(server, 'POST', '/api/organizations/create')).toHaveLength(0);
        expect(calls(server, 'POST', '/billing/subscriptions')).toHaveLength(0);
      },
      TIMEOUT,
    );

    it(
      'creates the organization, subscribes it to Free, then continues with it active',
      async () => {
        const server = await startOrglessServer();
        pointAtServer(server);
        initGitRepo(harness.cwd.path);

        const session = harness.runInteractive('init', { browserToken: TOKEN });
        await session.accept(CREATE_PROMPT);
        await nameTheOrganization(session);
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(`Created organization 'Brand New Org' (key: ${NEW_ORG})`);
        expect(result.stdout).toContain("It's on the Free plan");
        expect(result.stdout).toContain(`/organizations/${NEW_ORG}/billing`);
        const [creation] = calls(server, 'POST', '/api/organizations/create');
        const form = new URLSearchParams(creation.body);
        expect(form.get('key')).toBe(NEW_ORG);
        expect(form.get('name')).toBe('Brand New Org');
        const [subscription] = calls(server, 'POST', '/billing/subscriptions');
        expect(JSON.parse(subscription.body ?? '{}')).toMatchObject({
          entityId: `${NEW_ORG}-uuid-v4`,
          priceId: 'price-free',
          email: 'fake-user@example.com',
        });
        expect(subscription.timestamp).toBeGreaterThanOrEqual(creation.timestamp);
        const connection = harness.stateJsonFile.asJson().auth.connections[0] as { orgKey: string };
        expect(connection.orgKey).toBe(NEW_ORG);
        expect(result.stderr).toContain(NO_PROJECT);
        expect(calls(server, 'POST', '/api/projects/create')).toHaveLength(0);
      },
      TIMEOUT,
    );

    it(
      'waits for Cloud to expose the new organization before subscribing it',
      async () => {
        const server = await startOrglessServer((builder) =>
          builder.withCreatedOrganizationHiddenFor(2),
        );
        pointAtServer(server);
        initGitRepo(harness.cwd.path);

        const session = harness.runInteractive('init', { browserToken: TOKEN });
        await session.accept(CREATE_PROMPT);
        await nameTheOrganization(session);
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(calls(server, 'GET', '/organizations/organizations').length).toBeGreaterThan(2);
        expect(calls(server, 'POST', '/billing/subscriptions')).toHaveLength(1);
      },
      TIMEOUT,
    );

    it(
      'retries with a random suffix when the derived key is taken',
      async () => {
        const server = await startOrglessServer((builder) =>
          builder.withVisibleOrganizations([{ key: NEW_ORG, name: 'Someone else' }]),
        );
        pointAtServer(server);
        initGitRepo(harness.cwd.path);

        const session = harness.runInteractive('init', { browserToken: TOKEN });
        await session.accept(CREATE_PROMPT);
        await nameTheOrganization(session);
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        const [creation] = calls(server, 'POST', '/api/organizations/create');
        expect(new URLSearchParams(creation.body).get('key')).toMatch(
          new RegExp(`^${NEW_ORG}-[0-9a-f]{6}$`),
        );
      },
      TIMEOUT,
    );

    it.each([403, 404])(
      'fails and names sonar integrate when creation answers %d',
      async (status) => {
        const server = await startOrglessServer((builder) =>
          builder.withOrganizationCreateRejected(status),
        );
        pointAtServer(server);

        const session = harness.runInteractive('init', { browserToken: TOKEN });
        await session.accept(CREATE_PROMPT);
        await nameTheOrganization(session);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(1);
        const output = result.stdout + result.stderr;
        expect(output).toContain('Organization creation is not available');
        expect(output).toContain("run 'sonar integrate'");
        expect(calls(server, 'POST', '/billing/subscriptions')).toHaveLength(0);
      },
      TIMEOUT,
    );

    it(
      'says the organization was created when the subscription step fails',
      async () => {
        const server = await startOrglessServer((builder) =>
          builder.withSubscriptionCreateRejected(500),
        );
        pointAtServer(server);

        const session = harness.runInteractive('init', { browserToken: TOKEN });
        await session.accept(CREATE_PROMPT);
        await nameTheOrganization(session);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(1);
        const output = result.stdout + result.stderr;
        expect(output).toContain(`Organization '${NEW_ORG}' was created`);
        expect(output).toContain('sign in again');
        expect(calls(server, 'POST', '/api/organizations/create')).toHaveLength(1);
      },
      TIMEOUT,
    );

    it(
      'makes no billing call for an account that already has an organization',
      async () => {
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
        const server = await newCloudServer()
          .withOrganizations([{ key: ORG, name: 'My Org' }])
          .start();
        pointAtServer(server);
        initGitRepo(harness.cwd.path);

        const session = harness.runInteractive('init', { browserToken: TOKEN });
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(
          server.getRecordedRequests().filter((r) => r.path.startsWith('/billing/subscriptions')),
        ).toHaveLength(0);
        expect(calls(server, 'POST', '/api/organizations/create')).toHaveLength(0);
        expect(result.stdout).not.toContain(SELECT_PROMPT);
        const connection = harness.stateJsonFile.asJson().auth.connections[0] as { orgKey: string };
        expect(connection.orgKey).toBe(ORG);
        expect(calls(server, 'POST', '/api/projects/create')).toHaveLength(0);
      },
      TIMEOUT,
    );
  });

  describe('organization creation for an account with organizations', () => {
    const NEW_ORG = 'brand-new-org';
    const SECOND_ORG = 'second-org';

    async function startServer(
      organizations: { key: string; name: string }[],
      configure: (server: FakeSonarQubeServerBuilder) => void = () => {},
    ) {
      harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
      harness.state().withTelemetryEnabled();
      const builder = newCloudServer().withOrganizations(organizations);
      configure(builder);
      const server = await builder.start();
      harness.cwd.writeFile(
        'sonar-project.properties',
        `sonar.host.url=${server.recordedAuthServerUrl()}\n`,
      );
      return server;
    }

    function calls(server: FakeSonarQubeServer, method: string, path: string) {
      return server.getRecordedRequests().filter((r) => r.method === method && r.path === path);
    }

    /** Moves past the memberships and manual entry to the creation option, which comes last. */
    async function chooseCreate(
      session: ReturnType<typeof harness.runInteractive>,
      membershipCount: number,
    ) {
      await session.waitText(SELECT_PROMPT);
      for (let i = 0; i <= membershipCount; i++) {
        session.keyDown();
      }
      session.keyEnter();
    }

    async function nameTheOrganization(session: ReturnType<typeof harness.runInteractive>) {
      await session.waitText('Organization name');
      session.write('Brand New Org');
      session.keyEnter();
    }

    it.each([
      [
        'several memberships',
        [
          { key: ORG, name: 'My Org' },
          { key: SECOND_ORG, name: 'Second Org' },
        ],
      ],
    ])(
      'creates a Free organization from the list with %s and continues with it',
      async (_title, organizations) => {
        const server = await startServer(organizations);
        initGitRepo(harness.cwd.path);

        const session = harness.runInteractive('init', { browserToken: TOKEN });
        await chooseCreate(session, organizations.length);
        await nameTheOrganization(session);
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        const [event] = readInitExecutedEvents(harness.sonarUserHome.path);
        expect(event.event_payload).toMatchObject({
          steps: expect.arrayContaining(['login:success', 'create_org:success']),
        });
        expect(result.stdout).not.toContain('Create an organization now?');
        expect(result.stdout).toContain(`Created organization 'Brand New Org' (key: ${NEW_ORG})`);
        const [creation] = calls(server, 'POST', '/api/organizations/create');
        expect(new URLSearchParams(creation.body).get('key')).toBe(NEW_ORG);
        const subscriptions = calls(server, 'POST', '/billing/subscriptions');
        expect(subscriptions).toHaveLength(1);
        expect(JSON.parse(subscriptions[0].body ?? '{}')).toMatchObject({
          entityId: `${NEW_ORG}-uuid-v4`,
          priceId: 'price-free',
        });
        const connection = harness.stateJsonFile.asJson().auth.connections[0] as { orgKey: string };
        expect(connection.orgKey).toBe(NEW_ORG);
        expect(calls(server, 'POST', '/api/projects/create')).toHaveLength(0);
      },
      TIMEOUT,
    );

    it(
      'creates nothing when the user cancels at the organization name',
      async () => {
        const server = await startServer([
          { key: ORG, name: 'My Org' },
          { key: SECOND_ORG, name: 'Second Org' },
        ]);

        const session = harness.runInteractive('init', { browserToken: TOKEN });
        await chooseCreate(session, 2);
        await session.waitText('Organization name');
        session.keyCtrlC();
        const result = await session.waitFinish();

        expect(result.exitCode).not.toBe(0);
        const [event] = readInitExecutedEvents(harness.sonarUserHome.path);
        expect(event.event_payload).toMatchObject({
          steps: ['login:success', 'create_org:failed'],
          stopped_at: 'create_org',
          failure_reason: 'cancelled',
        });
        expect(calls(server, 'POST', '/api/organizations/create')).toHaveLength(0);
        expect(calls(server, 'POST', '/billing/subscriptions')).toHaveLength(0);
        expect(calls(server, 'POST', '/api/projects/create')).toHaveLength(0);
      },
      TIMEOUT,
    );

    it.each([403, 404])(
      'falls back to the list without the option when creation answers %d',
      async (status) => {
        const server = await startServer(
          [
            { key: ORG, name: 'My Org' },
            { key: SECOND_ORG, name: 'Second Org' },
          ],
          (builder) => builder.withOrganizationCreateRejected(status),
        );
        initGitRepo(harness.cwd.path);

        const session = harness.runInteractive('init', { browserToken: TOKEN });
        await chooseCreate(session, 2);
        await nameTheOrganization(session);
        await session.accept(SELECT_PROMPT);
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        const [event] = readInitExecutedEvents(harness.sonarUserHome.path);
        expect(event.event_payload).toMatchObject({
          steps: expect.arrayContaining(['login:success', 'create_org:failed']),
          // The chosen organization has no project for this directory, which ends the run.
          stopped_at: 'link',
          failure_reason: 'no_project_available',
        });
        expect(result.stderr).toContain(
          'Organization creation is not available for this account. Choose one of your organizations instead.',
        );
        expect(calls(server, 'POST', '/billing/subscriptions')).toHaveLength(0);
        const connection = harness.stateJsonFile.asJson().auth.connections[0] as { orgKey: string };
        expect(connection.orgKey).toBe(ORG);
        expect(calls(server, 'POST', '/api/projects/create')).toHaveLength(0);
      },
      TIMEOUT,
    );
  });

  it(
    'signs in through the browser when not signed in, then detects the project',
    async () => {
      harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
      const server = await newCloudServer()
        .withOrganizations([{ key: ORG, name: 'My Org' }])
        .withProject('p')
        .start();
      harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          project: {
            projectKey: 'p',
            serverUrl: server.recordedAuthServerUrl(),
            organization: ORG,
            path: '.',
          },
        }),
      );

      const session = harness.runInteractive('init', { browserToken: TOKEN });
      await session.decline(INTEGRATE_PROMPT);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("linked to the SonarQube project 'p'");
    },
    TIMEOUT,
  );

  describe('sonar integrate prompt', () => {
    async function startLinkedInit() {
      harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
      const serverUrl = await signInToCloud((server) => server.withProject('mapped'));
      initGitRepo(harness.cwd.path);
      writeSonarConfig(serverUrl);
      return harness.runInteractive('init');
    }

    it(
      'succeeds without repeating the hint when the user declines',
      async () => {
        const session = await startLinkedInit();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain("Next, run 'sonar integrate'");
        expect(result.stdout).toContain('Already set up. Nothing changed.');
        expect(result.stdout).not.toContain('\nSummary\n');
      },
      TIMEOUT,
    );

    it(
      'treats Ctrl+C in the integrate tool menu as a decline',
      async () => {
        const session = await startLinkedInit();
        await session.accept(INTEGRATE_PROMPT);
        await session.waitText('Select the tool you want to integrate with');
        session.keyCtrlC();
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).not.toContain('Could not set up your coding agents');
        expect(result.stdout + result.stderr).not.toContain('Onboarding cancelled.');
        expect(result.stdout).toContain('Project dashboard:');
        expect(harness.cwd.file('.sonar-config.json').asText()).toContain('"mapped"');
      },
      TIMEOUT,
    );

    it(
      'treats Ctrl+C at the optional offer as a decline',
      async () => {
        const session = await startLinkedInit();
        await session.waitText(INTEGRATE_PROMPT);
        session.keyCtrlC();
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).not.toContain('Onboarding cancelled.');
        expect(result.stdout).toContain('Project dashboard:');
        expect(result.stdout).toContain('Already set up. Nothing changed.');
        expect(harness.cwd.file('.sonar-config.json').asText()).toContain('"mapped"');
      },
      TIMEOUT,
    );

    it(
      'reports a newly saved mapping when the agent offer is cancelled',
      async () => {
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
        await signInToCloud((server) => server.withProject('mapped'));
        initGitRepo(harness.cwd.path);
        const session = harness.runInteractive('init --link mapped');
        await session.waitText(INTEGRATE_PROMPT);
        session.keyCtrlC();
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).not.toContain('Onboarding cancelled.');
        expect(result.stdout).toContain('Project dashboard:');
        expect(result.stdout).toContain('Commit .sonar-config.json.');
        expect(result.stdout).toContain('Setup complete. Linked to mapped.');
        expect(harness.cwd.file('.sonar-config.json').asText()).toContain('"mapped"');
      },
      TIMEOUT,
    );

    it(
      'does not ask without a terminal',
      async () => {
        const serverUrl = await signInToCloud(() => {});
        initGitRepo(harness.cwd.path);
        writeSonarConfig(serverUrl);

        const result = await harness.run('init');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain(INTEGRATE_PROMPT);
        expect(result.stdout).not.toContain("'sonar integrate'");
      },
      TIMEOUT,
    );
  });

  describe('no project found', () => {
    async function startServer(
      configure: (s: ReturnType<typeof newCloudServer>) => void = () => {},
    ) {
      const builder = newCloudServer();
      configure(builder);
      const server = await builder.start();
      harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
      return server;
    }

    function created(server: Awaited<ReturnType<typeof startServer>>) {
      return server.getRecordedRequests().filter((r) => r.path === '/api/projects/create');
    }

    it.each([
      '--create',
      '--project my-key',
      '--name Foo',
      '--visibility public',
      '--scan',
      '--scanner-property sonar.verbose=true',
      '--verbose',
      '--detach',
    ])('rejects the removed option %s as unknown', async (option) => {
      const result = await harness.run(`init --non-interactive ${option}`);

      expect(result.exitCode).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(`unknown option '${option.split(' ')[0]}'`);
    });

    describe('when the generated key already exists', () => {
      async function startWithExistingProject() {
        const { projectKey } = generateProjectProposal(
          harness.cwd.path,
          'https://gitlab.example.com/example/repository.git',
          ORG,
        );
        const server = await startServer((s) => s.withProject(projectKey));
        withRemote('https://gitlab.example.com/example/repository.git');
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
        return { projectKey, server };
      }

      it(
        'maps it without asking when nothing can be asked',
        async () => {
          const { projectKey, server } = await startWithExistingProject();

          const result = await harness.run('init --non-interactive');

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain(`Linked this directory to project '${projectKey}'`);
          expect(created(server)).toHaveLength(0);
          expect(harness.cwd.file('.sonar-config.json').asText()).toContain(projectKey);
        },
        TIMEOUT,
      );

      it(
        'maps it without asking with --link',
        async () => {
          const { projectKey, server } = await startWithExistingProject();

          const result = await harness.run('init --non-interactive --link');

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain(`Linked this directory to project '${projectKey}'`);
          expect(created(server)).toHaveLength(0);
          expect(harness.cwd.file('.sonar-config.json').asText()).toContain(projectKey);
        },
        TIMEOUT,
      );

      it(
        'maps it only when the user accepts',
        async () => {
          const { projectKey, server } = await startWithExistingProject();

          const session = harness.runInteractive('init');
          await session.accept('Link this directory');
          await chooseRepositoryRoot(session);
          await session.decline(INTEGRATE_PROMPT);
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain(`Linked this directory to project '${projectKey}'`);
          expect(result.stdout).not.toContain('Created project');
          expect(result.stdout.match(/Project dashboard:/g)).toHaveLength(1);
          expect(created(server)).toHaveLength(0);
          expect(harness.cwd.file('.sonar-config.json').asText()).toContain(projectKey);
        },
        TIMEOUT,
      );

      it(
        'creates nothing when the user declines it and every other project',
        async () => {
          const { server } = await startWithExistingProject();

          const session = harness.runInteractive('init');
          await session.decline('Link this directory');
          await session.decline('another existing project');
          await session.decline(INTEGRATE_PROMPT);
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(result.stdout + result.stderr).not.toContain('Project key');
          expect(created(server)).toHaveLength(0);
          expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
        },
        TIMEOUT,
      );
    });

    describe('when the generated key already exists for a repository that can be bound', () => {
      async function startWithUnboundProject(
        configure: (s: ReturnType<typeof newCloudServer>) => void = () => {},
      ) {
        const { projectKey } = generateProjectProposal(harness.cwd.path, GITHUB_REMOTE, ORG);
        const server = await startServer((s) => {
          withImportableRepo('github', 'example/repository')(s);
          s.withProject(projectKey);
          configure(s);
        });
        withRemote(GITHUB_REMOTE);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
        return { projectKey, server };
      }

      function provisioned(server: FakeSonarQubeServer) {
        return server
          .getRecordedRequests()
          .filter((r) => r.path === '/api/alm_integration/provision_projects');
      }

      it(
        'maps it without asking instead of binding a new project when nothing can be asked',
        async () => {
          const { projectKey, server } = await startWithUnboundProject();

          const result = await harness.run('init --non-interactive');

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain(`Linked this directory to project '${projectKey}'`);
          expect(result.stdout + result.stderr).toContain(
            `Bind project '${projectKey}' to the repository in its administration settings`,
          );
          expect(provisioned(server)).toHaveLength(0);
          expect(created(server)).toHaveLength(0);
          expect(harness.cwd.file('.sonar-config.json').asText()).toContain(projectKey);
        },
        TIMEOUT,
      );

      it(
        'does not call it unbound when the binding could not be checked',
        async () => {
          const { projectKey } = await startWithUnboundProject((s) =>
            s.withProjectBindingsStatus(500),
          );

          const result = await harness.run('init --non-interactive');

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain(`Linked this directory to project '${projectKey}'`);
          expect(result.stdout + result.stderr).not.toContain(`Bind project '${projectKey}'`);
        },
        TIMEOUT,
      );

      it(
        'offers to link it before offering to bind a new project',
        async () => {
          const { projectKey, server } = await startWithUnboundProject();

          const session = harness.runInteractive('init');
          await session.accept('Link this directory');
          await chooseRepositoryRoot(session);
          await session.decline(INTEGRATE_PROMPT);
          const result = await session.waitFinish();

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain(
            `A SonarQube project already exists for this directory: '${projectKey}', but it is not bound to the repository.`,
          );
          expect(result.stdout + result.stderr).toContain(
            `Bind project '${projectKey}' to the repository in its administration settings`,
          );
          expect(result.stdout).not.toContain('How do you want to set up this repo');
          expect(provisioned(server)).toHaveLength(0);
          expect(harness.cwd.file('.sonar-config.json').asText()).toContain(projectKey);
        },
        TIMEOUT,
      );

      it(
        'links the existing generated project with --bind',
        async () => {
          const { projectKey, server } = await startWithUnboundProject();

          const result = await harness.run('init --non-interactive --bind');

          expect(result.exitCode).toBe(0);
          expect(result.stdout + result.stderr).toContain(
            `--bind did not create a project: '${projectKey}' already exists, so the directory was linked to it.`,
          );
          expect(result.stdout + result.stderr).not.toContain('already exists for this repository');
          expect(provisioned(server)).toHaveLength(0);
          expect(harness.cwd.exists('.sonar-config.json')).toBe(true);
        },
        TIMEOUT,
      );

      it(
        'fails instead of binding when the lookup fails',
        async () => {
          const { server } = await startWithUnboundProject((s) => s.withComponentShowStatus(500));

          const result = await harness.run('init --non-interactive');

          expect(result.exitCode).not.toBe(0);
          expect(provisioned(server)).toHaveLength(0);
          expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
        },
        TIMEOUT,
      );
    });

    it(
      'says no project can be created, and still offers sonar integrate',
      async () => {
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
        const server = await startServer();
        initGitRepo(harness.cwd.path);

        const session = harness.runInteractive('init');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain(
          `${NO_PROJECT} Creating a project without repository binding is not supported.`,
        );
        expect(result.stderr).toContain("Run 'sonar init --link <key>'");
        expect(created(server)).toHaveLength(0);
        expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
        expect(result.stdout).not.toContain("Next, run 'sonar integrate'");
      },
      TIMEOUT,
    );

    it(
      'does not offer sonar integrate when nothing was created once anything is integrated',
      async () => {
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
        const server = await startServer();
        initGitRepo(harness.cwd.path);
        harness.state().withSqaaFeature(harness.cwd.path, 'integrated_project');

        const result = await harness.runInteractive('init').waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain(NO_PROJECT);
        expect(created(server)).toHaveLength(0);
        expect(result.stdout).not.toContain("'sonar integrate'");
      },
      TIMEOUT,
    );
  });

  describe('--dry-run', () => {
    function createRequests(
      server: Awaited<ReturnType<ReturnType<typeof newCloudServer>['start']>>,
    ) {
      return server.getRecordedRequests().filter((r) => r.path === '/api/projects/create');
    }

    it(
      'previews binding the repository without importing it',
      async () => {
        const server = await newCloudServer()
          .withOrganizations([
            { key: ORG, name: ORG, alm: { key: 'github' }, actions: { admin: true } },
          ])
          .withDopRepositories(ORG, [
            { id: 'repo-1', name: 'repository', slug: 'example/repository' },
          ])
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote(GITHUB_REMOTE);

        const result = await harness.run('init --non-interactive --bind --dry-run');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('DRY RUN: no changes will be made');
        expect(result.stdout).toContain(
          "Would create a project bound to the repository 'example/repository'",
        );
        expect(result.stdout).toContain('Run without --dry-run to apply');
        expect(result.stdout.trimEnd().split('\n').at(-1)).toContain(
          'Dry run complete. Nothing was changed.',
        );
        expect(result.stdout).not.toContain('Project dashboard:');
        expect(createRequests(server)).toHaveLength(0);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'fails like the real run when --bind needs a browser authorization without a terminal',
      async () => {
        const server = await newCloudServer()
          .withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }])
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote(GITHUB_REMOTE);

        const result = await harness.run('init --non-interactive --bind --dry-run');

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(
          `Organization '${ORG}' is not linked to your DevOps platform`,
        );
        expect(result.stderr).toContain(`/organizations/${ORG}/edit?category=binding`);
        expect(result.stderr).not.toContain('utm_');
        expect(result.stdout).not.toContain('Would create a project bound');
      },
      TIMEOUT,
    );

    it(
      'still asks for the missing consent a real run would need',
      async () => {
        const server = await newCloudServer().start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        initGitRepo(harness.cwd.path);

        const result = await harness.run('init --non-interactive --dry-run');

        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain(NO_PROJECT);
      },
      TIMEOUT,
    );

    it(
      'does not sign in, since that saves credentials',
      async () => {
        const result = await harness.run('init --non-interactive --dry-run');

        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain('a dry run cannot sign in');
      },
      TIMEOUT,
    );
  });

  describe('GitLab.com binding', () => {
    const SLUG = 'group/subgroup/repository';

    function provisionRequests(server: FakeSonarQubeServer) {
      return server
        .getRecordedRequests()
        .filter((request) => request.path === '/api/alm_integration/provision_projects');
    }

    it.each([
      ['https://gitlab.com/example/repository.git', 'example/repository'],
      ['git@gitlab.com:group/subgroup/repository.git', SLUG],
      ['ssh://git@gitlab.com/group/subgroup/repository.git', SLUG],
      ['git@altssh.gitlab.com:group/subgroup/repository.git', SLUG],
      ['ssh://git@altssh.gitlab.com:443/group/subgroup/repository.git', SLUG],
      ['https://gitlab.com/group/subgroup/repository.git', SLUG],
    ])(
      'binds %s using the repository ID and saves its mapping',
      async (remote, slug) => {
        const server = await newCloudServer()
          .withOrganizations([
            { key: ORG, name: ORG, alm: { key: 'gitlab' }, actions: { admin: true } },
          ])
          .withDopRepositories(ORG, [
            { id: 'wrong-repo', name: 'repository', slug: 'other/subgroup/repository' },
            { id: 'gitlab-repo', name: 'repository', slug },
          ])
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote(remote);

        const result = await harness.run('init --non-interactive --bind');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project');
        const requests = provisionRequests(server);
        expect(requests).toHaveLength(1);
        expect(new URLSearchParams(requests[0].body ?? '').get('installationKeys')).toBe(
          'gitlab-repo',
        );
        const config = harness.cwd.file('.sonar-config.json').asJson() as {
          project: { projectKey: string; organization: string };
        };
        expect(config.project.organization).toBe(ORG);
        expect(result.stdout).toContain(config.project.projectKey);
      },
      TIMEOUT,
    );

    it(
      'offers interactive binding after GitLab organization authorization',
      async () => {
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
        const server = await newCloudServer()
          .withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }])
          .withDopRepositories(ORG, [{ id: 'gitlab-repo', name: 'repository', slug: SLUG }])
          .withOrganizationBindingAppearingAfter(ORG, 'gitlab', 1)
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote('git@gitlab.com:group/subgroup/repository.git');

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.accept('Authorize it in the browser');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project');
        expect(result.stdout).toContain(`/organizations/${ORG}/edit?category=binding`);
        // The Organization step already names it, so the project step does not repeat it.
        expect(result.stdout.match(/Organization: /g)).toHaveLength(1);
        expect(result.stdout).not.toContain('utm_');
        expect(provisionRequests(server)).toHaveLength(1);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(true);
      },
      TIMEOUT,
    );

    it(
      'creates nothing when GitLab authorization is declined',
      async () => {
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
        const server = await newCloudServer()
          .withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }])
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote(GITLAB_REMOTE);

        const session = harness.runInteractive('init --bind');
        await session.decline('Authorize it in the browser');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(provisionRequests(server)).toHaveLength(0);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'requires a browser link for a noninteractive unlinked organization',
      async () => {
        const server = await newCloudServer()
          .withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }])
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote(GITLAB_REMOTE);

        const result = await harness.run('init --non-interactive --bind');

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(`/organizations/${ORG}/edit?category=binding`);
        expect(result.stderr).not.toContain('utm_');
        expect(provisionRequests(server)).toHaveLength(0);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );
  });

  describe('Bitbucket Cloud binding', () => {
    function provisionRequests(server: FakeSonarQubeServer) {
      return server
        .getRecordedRequests()
        .filter((request) => request.path === '/api/alm_integration/provision_projects');
    }

    it(
      'reads the workspace from organization bindings when the organization record has no alm',
      async () => {
        const server = await newCloudServer()
          .withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }])
          .withOrganizationBinding(ORG, 'bitbucket', 'https://bitbucket.org/denis-leang/')
          .withDopRepositories(ORG, [
            { id: '{bitbucket-repo-uuid}', name: 'node-sast', slug: 'node-sast' },
          ])
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote('git@ssh.bitbucket.org:denis-leang/node-sast.git');

        const result = await harness.run('init --non-interactive --bind');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project');
        const requests = provisionRequests(server);
        expect(requests).toHaveLength(1);
        expect(new URLSearchParams(requests[0].body ?? '').get('installationKeys')).toBe(
          '{bitbucket-repo-uuid}',
        );
        expect(harness.cwd.exists('.sonar-config.json')).toBe(true);
      },
      TIMEOUT,
    );

    it.each([
      'https://bitbucket.org/workspace/repository',
      'git@bitbucket.org:workspace/repository.git',
      'ssh://git@bitbucket.org/workspace/repository.git',
      'https://bitbucket.org/workspace/repository.git',
      'git@ssh.bitbucket.org:workspace/repository.git',
      'git@altssh.bitbucket.org:workspace/repository.git',
      'ssh://git@ssh.bitbucket.org/workspace/repository.git',
      'ssh://git@altssh.bitbucket.org:443/workspace/repository.git',
    ])(
      'binds %s using the repository ID and saves its mapping',
      async (remote) => {
        const server = await newCloudServer()
          .withOrganizations([
            {
              key: ORG,
              name: ORG,
              alm: { key: 'bitbucket', url: 'https://bitbucket.org/workspace' },
              actions: { admin: true },
            },
          ])
          .withDopRepositories(ORG, [
            { id: 'wrong-repo', name: 'repository', slug: 'other/subgroup/repository' },
            { id: '{bitbucket-repo-uuid}', name: 'repository', slug: 'repository' },
          ])
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote(remote);

        const result = await harness.run('init --non-interactive --bind');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project');
        const requests = provisionRequests(server);
        expect(requests).toHaveLength(1);
        expect(new URLSearchParams(requests[0].body ?? '').get('installationKeys')).toBe(
          '{bitbucket-repo-uuid}',
        );
        const config = harness.cwd.file('.sonar-config.json').asJson() as {
          project: { projectKey: string; organization: string };
        };
        expect(config.project.organization).toBe(ORG);
        expect(result.stdout).toContain(config.project.projectKey);
      },
      TIMEOUT,
    );

    it.each([
      'https://bitbucket.org/workspace/repository.git',
      'git@bitbucket.org:workspace/repository.git',
      'git@ssh.bitbucket.org:workspace/repository.git',
      'ssh://git@altssh.bitbucket.org:443/workspace/repository.git',
    ])(
      'offers interactive binding after Bitbucket organization authorization for %s',
      async (remote) => {
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
        const server = await newCloudServer()
          .withOrganizations([
            {
              key: ORG,
              name: ORG,
              alm: { key: '', url: 'https://bitbucket.org/workspace' },
              actions: { admin: true },
            },
          ])
          .withDopRepositories(ORG, [
            { id: '{bitbucket-repo-uuid}', name: 'repository', slug: 'repository' },
          ])
          .withOrganizationBindingAppearingAfter(ORG, 'bitbucket', 1)
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote(remote);

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.accept('Authorize it in the browser');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project');
        expect(result.stdout).toContain(`/organizations/${ORG}/edit?category=binding`);
        expect(result.stdout).not.toContain('utm_');
        expect(provisionRequests(server)).toHaveLength(1);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(true);
      },
      TIMEOUT,
    );

    it(
      'creates nothing when Bitbucket authorization is declined',
      async () => {
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
        const server = await newCloudServer()
          .withOrganizations([
            {
              key: ORG,
              name: ORG,
              alm: { key: '', url: 'https://bitbucket.org/workspace' },
              actions: { admin: true },
            },
          ])
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote('https://bitbucket.org/workspace/repository.git');

        const session = harness.runInteractive('init --bind');
        await session.decline('Authorize it in the browser');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(provisionRequests(server)).toHaveLength(0);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it.each(['', ' --dry-run'])(
      'requires a browser link for a noninteractive unlinked organization%s',
      async (dryRun) => {
        const server = await newCloudServer()
          .withOrganizations([
            {
              key: ORG,
              name: ORG,
              alm: { key: '', url: 'https://bitbucket.org/workspace' },
              actions: { admin: true },
            },
          ])
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote('https://bitbucket.org/workspace/repository.git');

        const result = await harness.run(`init --non-interactive --bind${dryRun}`);

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(`/organizations/${ORG}/edit?category=binding`);
        expect(result.stderr).not.toContain('utm_');
        expect(provisionRequests(server)).toHaveLength(0);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );
  });

  describe('Bitbucket Cloud dry run', () => {
    it.each([true, false])(
      'does not authorize, provision, or map (linked: %s)',
      async (linked) => {
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
        const server = await newCloudServer()
          .withOrganizations([
            {
              key: ORG,
              name: ORG,
              ...(linked ? { alm: { key: 'bitbucket' } } : {}),
              actions: { admin: true },
            },
          ])
          .withDopRepositories(ORG, [
            { id: '{repo-uuid}', name: 'repository', slug: 'workspace/repository' },
          ])
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote('https://bitbucket.org/workspace/repository.git');
        const result = await harness.run('init --bind --dry-run');
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('workspace/repository');
        expect(
          server.getRecordedRequests().filter((request) => request.method === 'POST'),
        ).toHaveLength(0);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );
  });

  describe('intent options', () => {
    function projectsCreated(server: FakeSonarQubeServer) {
      return server.getRecordedRequests().filter((r) => r.path === '/api/projects/create');
    }

    it(
      'rejects two intent options together before signing in',
      async () => {
        const result = await harness.run('init --non-interactive --link --bind');

        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain('--link, --bind cannot be combined');
      },
      TIMEOUT,
    );

    it(
      'rejects --link <key> with several folders',
      async () => {
        initGitRepo(harness.cwd.path);
        harness.cwd.writeFile('api/.keep', '');
        harness.cwd.writeFile('web/.keep', '');
        const link = await harness.run('init api web --non-interactive --link api-key');

        expect(link.exitCode).toBe(2);
        expect(link.stderr).toContain(
          '--link <key> names one project, but several folders are given.',
        );
      },
      TIMEOUT,
    );

    it(
      'links the project bound to the repository with --link',
      async () => {
        await signInToCloud((server) =>
          server.withProject('bound_project').withGitRemoteBinding(GITHUB_REMOTE, 'bound_project'),
        );
        withRemote(GITHUB_REMOTE);

        const result = await harness.run('init --non-interactive --link');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Linked this directory to project 'bound_project'");
        expect(result.stdout + result.stderr).not.toContain("Bind project 'bound_project'");
        expect(result.stdout + result.stderr).not.toContain('--bind did not create a project');
        expect(harness.cwd.file('.sonar-config.json').asText()).toContain('bound_project');
      },
      TIMEOUT,
    );

    it(
      'links the repository project with --bind',
      async () => {
        await signInToCloud((server) =>
          server.withGitRemoteBinding(GITHUB_REMOTE, 'bound_project'),
        );
        withRemote(GITHUB_REMOTE);

        const result = await harness.run('init --non-interactive --bind');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Linked this directory to project 'bound_project'");
        expect(result.stdout + result.stderr).toContain(
          "--bind did not create a project: 'bound_project' already exists, so the directory was linked to it.",
        );
        expect(harness.cwd.file('.sonar-config.json').asText()).toContain('bound_project');
      },
      TIMEOUT,
    );

    it(
      'links the project named with --link <key>, without creating one',
      async () => {
        const server = await newCloudServer().withProject('chosen').start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote(GITHUB_REMOTE);

        const result = await harness.run('init --non-interactive --link chosen');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Linked this directory to project 'chosen'");
        expect(projectsCreated(server)).toHaveLength(0);
      },
      TIMEOUT,
    );

    it(
      'fails when --link <key> names a project that does not exist',
      async () => {
        await signInToCloud(() => {});
        initGitRepo(harness.cwd.path);

        const result = await harness.run('init --non-interactive --link missing');

        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain("--link names project 'missing', which does not exist");
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'asks for a key when --link finds no project',
      async () => {
        await signInToCloud(() => {});
        withRemote(GITHUB_REMOTE);

        const result = await harness.run('init --non-interactive --link');

        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain('--link found no SonarQube project for this directory');
        expect(result.stderr).toContain('Name its project: sonar init <folder>=<project key>.');
      },
      TIMEOUT,
    );

    it(
      'lets the user pick a project with the sonar link picker when --link finds none',
      async () => {
        await signInToCloud((server) =>
          server.withProject('other_project', (p) => p.withProjectStatus('OK')),
        );
        withRemote(GITHUB_REMOTE);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });

        const session = harness.runInteractive('init --link');
        await session.waitText('Choose a project');
        session.write('other');
        await session.waitText('1 match');
        session.keyEnter();
        await chooseRepositoryRoot(session);
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Linked this directory to project 'other_project'");
        expect(result.stdout).toContain('Setup complete. Linked to other_project.');
        expect(result.stdout.indexOf('\nAnalysis\n')).toBeLessThan(
          result.stdout.indexOf('\nSummary\n'),
        );
        expect(harness.cwd.file('.sonar-config.json').asText()).toContain('other_project');
      },
      TIMEOUT,
    );

    it(
      'links nothing when the user abandons the --link project picker',
      async () => {
        await signInToCloud((server) =>
          server.withProject('other_project', (p) => p.withProjectStatus('OK')),
        );
        withRemote(GITHUB_REMOTE);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });

        const session = harness.runInteractive('init --link');
        await session.waitText('Choose a project');
        session.keyCtrlC();
        await session.waitText('Abandon linking a project');
        session.write('y');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain('Linked this directory');
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'links nothing when the folder choice is cancelled after picking a --link project',
      async () => {
        await signInToCloud((server) =>
          server.withProject('other_project', (p) => p.withProjectStatus('OK')),
        );
        withRemote(GITHUB_REMOTE);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });

        const session = harness.runInteractive('init --link');
        await session.waitText('Choose a project');
        session.write('other');
        await session.waitText('1 match');
        session.keyEnter();
        await session.waitText('Choose the folder to link');
        session.keyCtrlC();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain('Linked this directory');
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'says why --bind is unavailable, creating nothing',
      async () => {
        const server = await newCloudServer().start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote('https://gitlab.example.com/example/repository.git');

        const result = await harness.run('init --non-interactive --bind');

        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain(
          '--bind is unavailable: the git remote is not a GitHub, Azure DevOps, GitLab.com, or Bitbucket Cloud repository.',
        );
        expect(result.stderr).toContain("Run 'sonar init' again with --link <key>");
        expect(result.stderr).not.toContain('--create');
        expect(projectsCreated(server)).toHaveLength(0);
      },
      TIMEOUT,
    );

    it(
      'says --bind needs a git remote when there is none',
      async () => {
        await signInToCloud(() => {});
        initGitRepo(harness.cwd.path);

        const result = await harness.run('init --non-interactive --bind');

        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain('--bind is unavailable: this directory has no git remote.');
      },
      TIMEOUT,
    );

    it(
      'creates a bound project without asking with --bind',
      async () => {
        await signInToCloud(withImportableRepo('github', 'example/repository'));
        withRemote(GITHUB_REMOTE);

        const result = await harness.run('init --non-interactive --bind');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project');
        expect(harness.cwd.file('.sonar-config.json').asText()).toContain('"projectKey"');
      },
      TIMEOUT,
    );

    it(
      'fails with the authorization link when --bind needs the organization linked first',
      async () => {
        const server = await newCloudServer()
          .withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }])
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote(GITHUB_REMOTE);

        const result = await harness.run('init --non-interactive --bind');

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(
          `Organization '${ORG}' is not linked to your DevOps platform`,
        );
        expect(result.stderr).toContain(`/organizations/${ORG}/edit?category=binding`);
        expect(result.stderr).not.toContain('utm_');
        expect(projectsCreated(server)).toHaveLength(0);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'warns that the intent is ignored when the directory is already set up',
      async () => {
        const serverUrl = await signInToCloud((server) => server.withProject('mapped'));
        initGitRepo(harness.cwd.path);
        writeSonarConfig(serverUrl);

        const result = await harness.run('init --non-interactive --link other');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain(
          "--link ignored: this directory is already linked in .sonar-config.json. To link it to 'other' instead, run 'sonar link other'.",
        );
      },
      TIMEOUT,
    );
  });

  describe('interactive', () => {
    beforeEach(() => {
      harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
    });

    it(
      'creates a bound project, maps it and never writes a token when the user agrees to bind',
      async () => {
        await signInToCloud(withImportableRepo('github', 'example/repository'));
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project');
        expect(result.stdout).not.toContain('The repository is bound');
        expect(result.stdout).toContain(
          'Project dashboard: https://sonarcloud.io/project/overview?id=',
        );
        expect(result.stdout.match(/Project dashboard:/g)).toHaveLength(1);
        expect(result.stdout.indexOf('Project dashboard:')).toBeGreaterThan(
          result.stdout.indexOf(INTEGRATE_PROMPT),
        );
        const config = harness.cwd.file('.sonar-config.json').asText();
        expect(config).toContain('"projectKey"');
        expect(config).not.toContain(TOKEN);
      },
      TIMEOUT,
    );

    it(
      'looks the organization up once for the whole bind',
      async () => {
        const server = await withImportableRepo(
          'github',
          'example/repository',
        )(newCloudServer()).start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        const lookups = server
          .getRecordedRequests()
          .filter((r) => r.path === '/api/organizations/search' && r.query.organizations === ORG);
        expect(lookups).toHaveLength(1);
      },
      TIMEOUT,
    );

    it(
      'creates a bound project for an Azure DevOps SSH remote',
      async () => {
        await signInToCloud(withImportableRepo('azure', 'project/repository'));
        withRemote('git@ssh.dev.azure.com:v3/example/project/repository');

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project');
      },
      TIMEOUT,
    );

    it(
      'creates a bound project for a legacy visualstudio.com remote',
      async () => {
        await signInToCloud(withImportableRepo('azure', 'project/repository'));
        withRemote('https://example.visualstudio.com/project/_git/repository');

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project');
      },
      TIMEOUT,
    );

    it(
      'prints the project dashboard once, after the integrate prompt',
      async () => {
        await signInToCloud(withImportableRepo('github', 'example/repository'));
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout.match(/Project dashboard:/g)).toHaveLength(1);
        const dashboardAt = result.stdout.indexOf('Project dashboard:');
        const integratePromptAt = result.stdout.indexOf(INTEGRATE_PROMPT);
        expect(dashboardAt).toBeGreaterThan(-1);
        expect(integratePromptAt).toBeLessThan(dashboardAt);
      },
      TIMEOUT,
    );

    it(
      'offers binding on Server and explains when no integration is configured',
      async () => {
        const server = await harness.newFakeServer().withAuthToken(TOKEN).start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN);
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain(NO_PROJECT);
        expect(result.stdout).toContain('How do you want to set up this repo');
        expect(result.stdout + result.stderr).toContain(
          'No DevOps platform integration is configured',
        );
      },
      TIMEOUT,
    );

    it(
      'waits for the DevOps platform authorization, then creates the bound project',
      async () => {
        await signInToCloud((server) =>
          server
            .withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }])
            .withDopRepositories(ORG, [
              { id: 'repo-1', name: 'repository', slug: 'example/repository' },
            ])
            .withOrganizationBindingAppearingAfter(ORG, 'github', 1),
        );
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.accept('Authorize it in the browser');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(`/organizations/${ORG}/edit?category=binding`);
        expect(result.stdout).not.toContain('utm_');
        expect(result.stdout).toContain('Created project');
      },
      TIMEOUT,
    );

    it(
      'fails when the repository is not among those the DevOps platform lists',
      async () => {
        await signInToCloud((server) =>
          server
            .withOrganizations([
              { key: ORG, name: ORG, alm: { key: 'github' }, actions: { admin: true } },
            ])
            .withDopRepositories(ORG, []),
        );
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(1);
        expect(result.stdout + result.stderr).toContain('example/repository');
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'does not offer binding for a remote whose repository cannot be derived',
      async () => {
        await signInToCloud(withImportableRepo('github', 'example/repository'));
        withRemote('https://github.com/example');

        const session = harness.runInteractive('init');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain(NO_PROJECT);
        expect(result.stdout).not.toContain('How do you want to set up this repo');
      },
      TIMEOUT,
    );

    it(
      'warns when the new project replaces the mapping of the same directory',
      async () => {
        await signInToCloud(withImportableRepo('github', 'example/repository'));
        withRemote(GITHUB_REMOTE);
        writeSonarConfig('https://sq.example.com');

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).toContain(
          "Replacing the mapping of this directory to 'mapped'",
        );
        const config = JSON.parse(harness.cwd.file('.sonar-config.json').asText());
        expect(config.project.projectKey).not.toBe('mapped');
      },
      TIMEOUT,
    );

    it(
      'says the project was created and how to link it when the mapping cannot be saved',
      async () => {
        await signInToCloud(withImportableRepo('github', 'example/repository'));
        withRemote(GITHUB_REMOTE);
        harness.cwd.writeFile('.sonar-config.json', '{ not json');

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(1);
        const output = result.stdout + result.stderr;
        expect(output).toContain('Created project');
        expect(output).toContain('could not save .sonar-config.json');
        expect(output).toContain('sonar link ');
      },
      TIMEOUT,
    );

    it(
      'creates a bound project for an Azure DevOps remote',
      async () => {
        await signInToCloud(withImportableRepo('azure', 'project/repository'));
        withRemote(AZURE_REMOTE);

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project');
      },
      TIMEOUT,
    );

    it(
      'creates nothing when the user declines to authorize the organization',
      async () => {
        await signInToCloud((server) =>
          server.withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }]),
        );
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyEnter();
        await session.decline('Authorize it in the browser');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain(NO_PROJECT);
        expect(result.stdout).not.toContain('Created project');
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'creates nothing when the user declines to bind the repository',
      async () => {
        await signInToCloud(() => {});
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyDown();
        session.keyDown();
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain(NO_PROJECT);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'links the project already bound to the remote, shows its results and never writes a token',
      async () => {
        await signInToCloud((server) =>
          server
            .withGitRemoteBinding(GITHUB_REMOTE, 'bound_project')
            .withProject('bound_project', (p) => p.withProjectStatus('OK')),
        );
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.accept('Link this directory');
        await chooseRepositoryRoot(session);
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Linked this directory to project 'bound_project'");
        expect(result.stdout).toContain('Quality gate: passed');
        expectDashboardBefore(result.stdout, 'bound_project', INTEGRATE_PROMPT);
        expect(result.stdout).not.toContain('Created project');
        const config = harness.cwd.file('.sonar-config.json').asText();
        expect(config).toContain('"projectKey": "bound_project"');
        expect(config).not.toContain(TOKEN);
      },
      TIMEOUT,
    );

    it(
      'asks again when several folders are ticked, since the agreed project links one folder',
      async () => {
        await signInToCloud((server) =>
          server.withGitRemoteBinding(GITHUB_REMOTE, 'bound_project').withProject('bound_project'),
        );
        withRemote(GITHUB_REMOTE);
        harness.cwd.writeFile('api/.keep', '');
        harness.cwd.writeFile('web/.keep', '');

        const session = harness.runInteractive('init');
        await session.accept('Link this directory');
        await session.waitText('Choose another');
        session.keyDown();
        session.keyEnter();
        await session.waitText('Choose the project folders');
        for (const [index, name] of ['api', 'web'].entries()) {
          session.write(name);
          await session.waitText('1 match');
          session.keyTab();
          await session.waitText(`${index + 1} selected`);
          session.write('\x7f'.repeat(name.length));
        }
        session.keyEnter();
        await chooseRepositoryRoot(session);
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Linked this directory to project 'bound_project'");
        expect(result.stderr).toContain(
          "Project 'bound_project' links to one folder. Tick a single folder, or name the folders to set up several projects: sonar init services/api services/web.",
        );
        expect(result.stdout).not.toContain('Generated project key');
        const config = harness.cwd.file('.sonar-config.json').asText();
        expect(config.match(/"projectKey"/g)).toHaveLength(1);
      },
      TIMEOUT,
    );

    it(
      'links the repository root, not the current subdirectory, when keeping the default folder',
      async () => {
        await signInToCloud((server) =>
          server.withGitRemoteBinding(GITHUB_REMOTE, 'bound_project').withProject('bound_project'),
        );
        withRemote(GITHUB_REMOTE);
        harness.cwd.writeFile('services/api/.keep', '');

        const session = harness.runInteractive('init', {
          cwd: join(harness.cwd.path, 'services', 'api'),
        });
        await session.accept('Link this directory');
        await chooseRepositoryRoot(session);
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        const config = JSON.parse(harness.cwd.file('.sonar-config.json').asText()) as {
          project: { projectKey: string; path: string };
        };
        expect(config.project).toMatchObject({ projectKey: 'bound_project', path: '.' });
      },
      TIMEOUT,
    );

    it(
      'lets the user pick another existing project with the sonar link picker when declining',
      async () => {
        await signInToCloud((server) =>
          server
            .withGitRemoteBinding(GITHUB_REMOTE, 'bound_project')
            .withProject('other_project', (p) => p.withProjectStatus('OK')),
        );
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.decline('Link this directory');
        await session.accept('another existing project');
        await session.waitText('Choose a project');
        session.write('other');
        await session.waitText('1 match');
        session.keyEnter();
        await chooseRepositoryRoot(session);
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Linked this directory to project 'other_project'");
        expect(result.stdout).toContain('Quality gate: passed');
        const config = harness.cwd.file('.sonar-config.json').asText();
        expect(config).toContain('"projectKey": "other_project"');
        expect(config).not.toContain('bound_project');
        expect(config).not.toContain(TOKEN);
      },
      TIMEOUT,
    );

    it(
      'creates nothing when the user declines every link',
      async () => {
        await signInToCloud((server) =>
          server.withGitRemoteBinding(GITHUB_REMOTE, 'bound_project').withProject('other_project'),
        );
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.decline('Link this directory');
        await session.decline('another existing project');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain('Choose a project');
        expect(result.stdout).not.toContain('Created project');
        expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'asks to abandon linking when the user leaves the project picker, then creates nothing',
      async () => {
        await signInToCloud((server) =>
          server.withGitRemoteBinding(GITHUB_REMOTE, 'bound_project').withProject('other_project'),
        );
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.decline('Link this directory');
        await session.accept('another existing project');
        await session.waitText('Choose a project');
        session.keyCtrlC();
        await session.waitText('Abandon linking a project');
        session.write('y');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).not.toContain('Project selection cancelled');
        expect(result.stdout).not.toContain('Created project');
        expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'reopens the project picker when the user does not abandon linking',
      async () => {
        await signInToCloud((server) =>
          server.withGitRemoteBinding(GITHUB_REMOTE, 'bound_project').withProject('other_project'),
        );
        withRemote(GITHUB_REMOTE);

        const session = harness.runInteractive('init');
        await session.decline('Link this directory');
        await session.accept('another existing project');
        await session.waitText('Choose a project');
        session.keyCtrlC();
        await session.decline('Abandon linking a project');
        await session.waitText('other_project');
        session.keyEnter();
        await chooseRepositoryRoot(session);
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Linked this directory to project 'other_project'");
      },
      TIMEOUT,
    );

    it(
      'fails with a sonar link hint, without creating a project, when the mapping cannot be written',
      async () => {
        await signInToCloud((server) =>
          server.withGitRemoteBinding(GITHUB_REMOTE, 'bound_project'),
        );
        withRemote(GITHUB_REMOTE);
        harness.cwd.writeFile('.sonar-config.json', '{ not json');

        const session = harness.runInteractive('init');
        await session.accept('Link this directory');
        await chooseRepositoryRoot(session);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(1);
        const output = result.stdout + result.stderr;
        expect(output).toContain(
          "Found project 'bound_project', but could not save .sonar-config.json",
        );
        expect(output).toContain('sonar link bound_project');
        expect(output).toContain("name the folder, as in 'sonar link .=<key>', to keep them.");
        expect(output).not.toContain('Create this project');
        expect(output).not.toContain('Created project');
      },
      TIMEOUT,
    );

    it(
      'keeps the could-not-save error and hint when the config cannot be read at all',
      async () => {
        await signInToCloud((server) =>
          server.withGitRemoteBinding(GITHUB_REMOTE, 'bound_project'),
        );
        withRemote(GITHUB_REMOTE);
        harness.cwd.writeFile('.sonar-config.json/.keep', '');

        const session = harness.runInteractive('init');
        await session.accept('Link this directory');
        await chooseRepositoryRoot(session);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(1);
        const output = result.stdout + result.stderr;
        expect(output).toContain(
          "Found project 'bound_project', but could not save .sonar-config.json",
        );
        expect(output).toContain('sonar link bound_project');
      },
      TIMEOUT,
    );
  });

  describe('monorepo', () => {
    const STALE_SERVER = 'https://sq.example.com';

    beforeEach(() => {
      harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
    });

    interface Root {
      path: string;
      key: string;
      /** Records another connection than the active one, as a mapping written elsewhere would. */
      stale?: boolean;
    }

    function writeMonorepoConfig(serverUrl: string, roots: Root[]) {
      initGitRepo(harness.cwd.path);
      for (const root of roots) {
        harness.cwd.writeFile(`${root.path}/.keep`, '');
      }
      harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          projects: roots.map(({ path, key, stale }) =>
            stale
              ? { projectKey: key, path, serverUrl: STALE_SERVER }
              : { projectKey: key, path, serverUrl, organization: ORG },
          ),
        }),
      );
    }

    interface WrittenConfig {
      project?: unknown;
      projects: { projectKey: string; path: string; serverUrl?: string }[];
    }

    function readConfig(): WrittenConfig {
      return JSON.parse(harness.cwd.file('.sonar-config.json').asText()) as WrittenConfig;
    }

    it(
      'confirms each root of the file on the remote and warns, without creating anything, about one it lacks, even without a terminal',
      async () => {
        const serverUrl = await signInToCloud((server) => server.withProject('api-key'));
        writeMonorepoConfig(serverUrl, [
          { path: 'api', key: 'api-key', stale: true },
          { path: 'web', key: 'web-key' },
        ]);
        const before = harness.cwd.file('.sonar-config.json').asText();

        const result = await harness.run('init api web --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Already configured (1):');
        expect(result.stdout).toContain('api: api-key');
        expect(result.stdout).not.toContain('Created');
        expect(result.stdout).toContain('Skipped (1):');
        expect(result.stdout).toContain('web: web-key (not found on the remote)');
        expect(result.stdout).not.toContain('To resume');
        expect(result.stderr).toContain(
          `.sonar-config.json links 'web-key' (web), but no such project exists in organization ${ORG}.`,
        );
        expect(result.stderr).toContain("Relink with 'sonar link <project key>'");
        expect(harness.cwd.file('.sonar-config.json').asText()).toBe(before);
      },
      TIMEOUT,
    );

    it(
      'warns about a missing linked root before it onboards the others',
      async () => {
        const serverUrl = await signInToCloud(() => {});
        writeMonorepoConfig(serverUrl, [{ path: 'api', key: 'api-key' }]);
        harness.cwd.writeFile('web/.keep', '');

        const session = harness.runInteractive('init api=api-key web=web-key');
        await session.waitText('Onboarding web');
        const beforeOnboarding = session.output();
        await session.decline(INTEGRATE_PROMPT);
        await session.waitFinish();

        expect(beforeOnboarding).toContain("links 'api-key' (api), but no such project exists");
      },
      TIMEOUT,
    );

    it(
      'warns separately about a root whose project belongs to another organization',
      async () => {
        const serverUrl = await signInToCloud((server) =>
          server.withProject('foreign-key', (project) => project.withOrganization('other-org')),
        );
        writeMonorepoConfig(serverUrl, [{ path: 'api', key: 'foreign-key' }]);

        const result = await harness.run('init api . --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain(
          "links 'foreign-key' (api), which belongs to another organization",
        );
        expect(result.stdout).not.toContain('Already configured');
      },
      TIMEOUT,
    );

    it(
      'only notes a root it could not check when the lookup fails',
      async () => {
        const serverUrl = await signInToCloud((server) => server.withComponentShowStatus(500));
        writeMonorepoConfig(serverUrl, [{ path: 'api', key: 'api-key' }]);

        const result = await harness.run('init api . --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain("Could not check whether 'api-key' (api) exists");
        expect(result.stderr).not.toContain('no such project exists');
      },
      TIMEOUT,
    );

    it(
      'still reports a mapped root that does not name, without touching it',
      async () => {
        const serverUrl = await signInToCloud((server) =>
          server.withProject('api-key').withProject('web-key'),
        );
        writeMonorepoConfig(serverUrl, [{ path: 'api', key: 'api-key' }]);
        harness.cwd.writeFile('web/.keep', '');

        const result = await harness.run('init api=api-key web=web-key --link --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Already configured (1):');
        expect(result.stdout).toContain('api: api-key');
        expect(result.stdout).toContain("Mapped web to project 'web-key'.");
        const { projects } = readConfig();
        expect(projects.map(({ path, projectKey }) => `${path}:${projectKey}`).sort()).toEqual([
          'api:api-key',
          'web:web-key',
        ]);
      },
      TIMEOUT,
    );

    it(
      'leaves already configured folders alone',
      async () => {
        const serverUrl = await signInToCloud((server) =>
          server.withProject('api-key').withProject('web-key'),
        );
        writeMonorepoConfig(serverUrl, [
          { path: 'api', key: 'api-key' },
          { path: 'web', key: 'web-key' },
        ]);
        const before = harness.cwd.file('.sonar-config.json').asText();

        const session = harness.runInteractive('init api web');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Already configured (2):');
        expect(result.stdout).toContain('api: api-key');
        expect(result.stdout).toContain('web: web-key');
        expect(harness.cwd.file('.sonar-config.json').asText()).toBe(before);
      },
      TIMEOUT,
    );

    it(
      'with --link still reports a mapped folder the user did not name, and asks for the named ones',
      async () => {
        const serverUrl = await signInToCloud((server) =>
          server.withProject('api-key').withProject('web-key').withProject('docs-key'),
        );
        writeMonorepoConfig(serverUrl, [{ path: 'api', key: 'api-key' }]);
        harness.cwd.writeFile('web/.keep', '');
        harness.cwd.writeFile('docs/.keep', '');

        const session = harness.runInteractive('init web docs --link');
        for (const key of ['web-key', 'docs-key']) {
          await session.waitText('Choose a project');
          session.write(key);
          await session.waitText('1 match');
          session.keyEnter();
        }
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Already configured (1):');
        expect(result.stdout).toContain('api: api-key');
        expect(result.stdout).toContain("Mapped web to project 'web-key'.");
        expect(result.stdout).toContain("Mapped docs to project 'docs-key'.");
      },
      TIMEOUT,
    );

    it(
      'with --link asks which existing project each folder gets, and never creates one',
      async () => {
        await signInToCloud((server) => server.withProject('api-key').withProject('web-key'));
        initGitRepo(harness.cwd.path);
        harness.cwd.writeFile('api/.keep', '');
        harness.cwd.writeFile('web/.keep', '');

        const session = harness.runInteractive('init api web --link');
        for (const key of ['api-key', 'web-key']) {
          await session.waitText('Choose a project');
          session.write(key);
          await session.waitText('1 match');
          session.keyEnter();
        }
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain('Generated project key');
        expect(result.stdout).toContain("Mapped api to project 'api-key'.");
        expect(result.stdout).toContain("Mapped web to project 'web-key'.");
        expect(readConfig().projects.map(({ projectKey }) => projectKey)).toEqual([
          'api-key',
          'web-key',
        ]);
      },
      TIMEOUT,
    );

    it(
      'with --link offers a folder that is already mapped another project, and keeps it when declined',
      async () => {
        const serverUrl = await signInToCloud((server) =>
          server.withProject('api-key').withProject('web-key'),
        );
        writeMonorepoConfig(serverUrl, [
          { path: 'api', key: 'api-key' },
          { path: 'web', key: 'web-key' },
        ]);
        const before = harness.cwd.file('.sonar-config.json').asText();

        const session = harness.runInteractive('init api web --link');
        await session.waitText('is already linked to project api-key');
        await session.decline('Link it to another project instead?');
        await session.waitText('is already linked to project web-key');
        await session.decline('Link it to another project instead?');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Already configured (2):');
        expect(harness.cwd.file('.sonar-config.json').asText()).toBe(before);
      },
      TIMEOUT,
    );

    it(
      'with --link remaps a folder that is already mapped when the user chooses another project',
      async () => {
        const serverUrl = await signInToCloud((server) =>
          server.withProject('api-key').withProject('web-key').withProject('other-key'),
        );
        writeMonorepoConfig(serverUrl, [
          { path: 'api', key: 'api-key' },
          { path: 'web', key: 'web-key' },
        ]);

        const session = harness.runInteractive('init api web --link');
        await session.waitText('Link it to another project instead?');
        session.write('y');
        await session.waitText('Choose a project');
        session.write('other-key');
        await session.waitText('1 match');
        session.keyEnter();
        await session.decline('Link it to another project instead?');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Mapped api to project 'other-key'.");
        const { projects } = readConfig();
        expect(projects.map(({ path, projectKey }) => `${path}:${projectKey}`).sort()).toEqual([
          'api:other-key',
          'web:web-key',
        ]);
      },
      TIMEOUT,
    );

    it(
      'reuses the keys the file already records for folders named without one, and leaves them as they are',
      async () => {
        const serverUrl = await signInToCloud((s) =>
          s.withProject('api-key').withProject('web-key'),
        );
        writeMonorepoConfig(serverUrl, [
          { path: 'api', key: 'api-key', stale: true },
          { path: 'web', key: 'web-key', stale: true },
        ]);
        const before = harness.cwd.file('.sonar-config.json').asText();

        const result = await harness.run('init api web --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain('Generated project key');
        expect(result.stdout).toContain('Already configured (2)');
        expect(harness.cwd.file('.sonar-config.json').asText()).toBe(before);
      },
      TIMEOUT,
    );

    it(
      'does not offer the monorepo flow in plain init for a config with several roots',
      async () => {
        const serverUrl = await signInToCloud((server) => server.withProject('api-key'));
        writeMonorepoConfig(serverUrl, [
          { path: '.', key: 'api-key' },
          { path: 'web', key: 'web-key' },
        ]);

        const session = harness.runInteractive('init');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.stdout).not.toContain('Onboard it as a monorepo');
        expect(result.stdout).toContain('Already set up. Nothing changed.');
        expect(result.stdout).not.toContain('Monorepo onboarding summary:');
      },
      TIMEOUT,
    );

    it(
      'takes the usual path in plain init for an empty projects array',
      async () => {
        await signInToCloud(() => {});
        initGitRepo(harness.cwd.path);
        harness.cwd.writeFile('.sonar-config.json', JSON.stringify({ projects: [] }));

        const session = harness.runInteractive('init');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.stdout).not.toContain('No project root is mapped');
        expect(result.stderr).toContain(NO_PROJECT);
      },
      TIMEOUT,
    );

    describe('with folder arguments', () => {
      function createdKeys(server: FakeSonarQubeServer) {
        return server
          .getRecordedRequests()
          .filter((request) => request.path === '/api/projects/create')
          .map((request) => new URLSearchParams(request.body).get('project'));
      }

      async function startServer(configure: (s: FakeSonarQubeServerBuilder) => void) {
        const builder = newCloudServer();
        configure(builder);
        const server = await builder.start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        return server;
      }

      /** A file with one link holds it as `project`, with several as a `projects` array. */
      function linkedRoots() {
        const { project, projects } = readConfig() as { project?: object; projects?: object[] };
        return projects ?? (project ? [project] : []);
      }

      function makeRepository(...directories: string[]) {
        initGitRepo(harness.cwd.path);
        for (const directory of directories) {
          harness.cwd.writeFile(`${directory}/.keep`, '');
        }
      }

      it(
        'maps an existing project and fails a missing one it cannot bind, without a prompt',
        async () => {
          const server = await startServer((s) => s.withProject('api-key'));
          makeRepository('api', 'web');

          const result = await harness.run('init --non-interactive api=api-key web=web-key');

          expect(result.stdout + result.stderr).toContain('web: Project web-key not found.');
          // Without a git remote, --bind could not create it either.
          expect(result.stdout + result.stderr).not.toContain('or use --bind');
          expect(createdKeys(server)).toEqual([]);
          expect(linkedRoots()).toMatchObject([{ path: 'api', projectKey: 'api-key' }]);
        },
        TIMEOUT,
      );

      it(
        'with --link maps the existing project, and reports a missing one without creating it',
        async () => {
          const server = await startServer((s) => s.withProject('api-key'));
          makeRepository('api', 'web');

          const result = await harness.run('init --link --non-interactive api=api-key web=web-key');

          expect(result.stdout + result.stderr).toContain('Project web-key not found.');
          expect(createdKeys(server)).toEqual([]);
          expect(linkedRoots()).toMatchObject([{ path: 'api', projectKey: 'api-key' }]);
        },
        TIMEOUT,
      );

      it.each([true, false])(
        'with --link checks generated keys and keeps valid folders (all exist: %s)',
        async (allExist) => {
          makeRepository('web', 'docs');
          const server = await startServer((s) => {
            s.withProject(generatedKey('web'));
            return allExist ? s.withProject(generatedKey('docs')) : s;
          });

          const result = await harness.run('init --link --non-interactive web docs');

          expect(result.exitCode).toBe(0);
          expect(createdKeys(server)).toEqual([]);
          const expected = [{ path: 'web', projectKey: generatedKey('web') }];
          if (allExist) {
            expected.push({ path: 'docs', projectKey: generatedKey('docs') });
          } else {
            expect(result.stdout + result.stderr).toContain(
              'docs: No project found. Name its project: sonar init docs=<project key>.',
            );
          }
          expect(linkedRoots()).toMatchObject(expected);
        },
        TIMEOUT,
      );

      it(
        'stops when a named key is the one the file records for another folder',
        async () => {
          const server = await startServer((s) => s.withProject('api-key'));
          makeRepository('api', 'web');
          const recorded = {
            project: {
              projectKey: 'api-key',
              path: 'api',
              serverUrl: server.recordedAuthServerUrl(),
              organization: ORG,
            },
          };
          harness.cwd.writeFile('.sonar-config.json', JSON.stringify(recorded));
          const before = harness.cwd.file('.sonar-config.json').asText();

          const result = await harness.run('init --non-interactive api web=api-key');

          expect(result.exitCode).toBe(2);
          expect(result.stderr).toContain(
            "sonar init resolves more than one directory to project 'api-key'.",
          );
          expect(result.stderr).toContain(
            'Name a different key for one of them with sonar init <path>=<project key>.',
          );
          expect(result.stderr).not.toContain('--root');
          expect(harness.cwd.file('.sonar-config.json').asText()).toBe(before);
        },
        TIMEOUT,
      );

      it(
        'previews the roots as a preview, creating and mapping nothing',
        async () => {
          const server = await startServer((s) => s.withProject('api-key'));
          makeRepository('api', 'web');

          const result = await harness.run(
            'init --non-interactive --dry-run api=api-key web=web-key',
          );

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain('Previewing web');
          expect(result.stdout).not.toContain('Onboarding web');
          expect(result.stdout).toContain('Monorepo onboarding preview:');
          expect(result.stdout).toContain('Would fail (1):');
          expect(result.stdout).toContain("Would link api to the existing project 'api-key'");
          expect(result.stdout).not.toContain('To resume');
          expect(createdKeys(server)).toEqual([]);
          expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
        },
        TIMEOUT,
      );

      it(
        'fails only the root that the file maps to another project',
        async () => {
          const serverUrl = await signInToCloud((s) => s.withProject('api-key'));
          writeMonorepoConfig(serverUrl, [{ path: 'api', key: 'other-key' }]);
          harness.cwd.writeFile('web/.keep', '');

          const result = await harness.run('init --non-interactive api=api-key web=web-key');

          const output = result.stdout + result.stderr;
          expect(output).toContain("api is already mapped to 'other-key'");
          expect(output).toContain("Remap it with 'sonar link api=api-key'.");
          expect(output).toContain('Skipped (1):');
          expect(output).toContain("api: api-key (already mapped to 'other-key')");
          // web has no project and cannot be bound, so it is the only failure.
          expect(output).toContain('Failed (1):');
          expect(output).toContain('web: Project web-key not found.');
          expect(readConfig().projects.find(({ path }) => path === 'api')?.projectKey).toBe(
            'other-key',
          );
          expect(readConfig().projects.some(({ projectKey }) => projectKey === 'web-key')).toBe(
            false,
          );
        },
        TIMEOUT,
      );

      function generatedKey(folder: string, remote?: string) {
        return generateProjectProposal(`${harness.cwd.path}/${folder}`, remote, ORG).projectKey;
      }

      it(
        'leaves folders that the file already links to the same projects as they are',
        async () => {
          const server = await startServer((s) => s.withProject('api-key').withProject('web-key'));
          makeRepository('api', 'web');
          const command = 'init --non-interactive api=api-key web=web-key';

          await harness.run(command);
          const rerun = await harness.run(command);

          expect(rerun.exitCode).toBe(0);
          expect(rerun.stdout).toContain('Already configured (2)');
          expect(createdKeys(server)).toEqual([]);
        },
        TIMEOUT,
      );

      it(
        'generates and prints the key of each folder named without one',
        async () => {
          const server = await startServer(() => {});
          makeRepository('web', 'docs');

          const result = await harness.run('init --non-interactive web docs');

          for (const folder of ['web', 'docs']) {
            const key = generatedKey(folder);
            expect(key).toMatch(new RegExp(`^my-org_${folder}-[0-9a-f]{12}$`));
            expect(result.stdout).toContain(`Generated project key for ${folder}: ${key}`);
          }
          expect(createdKeys(server)).toEqual([]);
        },
        TIMEOUT,
      );

      describe('on a repository that can be bound', () => {
        function batches(server: FakeSonarQubeServer) {
          return server
            .getRecordedRequests()
            .filter(
              (request) => request.path === '/api/alm_integration/provision_monorepo_projects',
            );
        }

        function makeBindableRepository(...directories: string[]) {
          for (const directory of directories) {
            harness.cwd.writeFile(`${directory}/.keep`, '');
          }
          withRemote(GITHUB_REMOTE);
        }

        const bindable = (s: FakeSonarQubeServerBuilder) =>
          withImportableRepo('github', 'example/repository')(s).withProject('api-key');

        it(
          'keeps Server edition guidance out of Cloud monorepo rejections',
          async () => {
            makeBindableRepository('web', 'docs');
            const server = await startServer((s) =>
              bindable(s)
                .withMonorepoProvisionRefusal(
                  generatedKey('docs', GITHUB_REMOTE),
                  'Monorepo binding is not supported',
                )
                .withMonorepoProvisionRefusal(
                  generatedKey('web', GITHUB_REMOTE),
                  'Monorepo binding is not supported',
                ),
            );
            const result = await harness.run('init --bind --non-interactive web docs');
            const output = result.stdout + result.stderr;
            expect(output).toContain('Monorepo binding is not supported');
            expect(output).not.toContain('Enterprise Edition');
            expect(batches(server)).toHaveLength(1);
            expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
          },
          TIMEOUT,
        );

        it(
          'asks once, binds every new root in one call and merges each mapping',
          async () => {
            const server = await startServer((s) => bindable(s));
            makeBindableRepository('api', 'web', 'docs');

            const session = harness.runInteractive('init api=api-key web docs');
            await session.accept('Bind the 2 new projects');
            await session.decline(INTEGRATE_PROMPT);
            const result = await session.waitFinish();

            expect(result.exitCode).toBe(0);
            expect(batches(server)).toHaveLength(1);
            expect(JSON.parse(batches(server)[0].body ?? '{}').projects).toMatchObject([
              { projectKey: generatedKey('web', GITHUB_REMOTE) },
              { projectKey: generatedKey('docs', GITHUB_REMOTE) },
            ]);
            expect(createdKeys(server)).toEqual([]);
            expect(result.stdout).toContain('Created and bound to the repository (2):');
            expect(
              readConfig()
                .projects.map(({ projectKey, path }) => `${path}=${projectKey}`)
                .sort(),
            ).toEqual([
              'api=api-key',
              `docs=${generatedKey('docs', GITHUB_REMOTE)}`,
              `web=${generatedKey('web', GITHUB_REMOTE)}`,
            ]);
          },
          TIMEOUT,
        );

        it(
          'binds every new root without asking with --bind, even without a terminal',
          async () => {
            const server = await startServer((s) => bindable(s));
            makeBindableRepository('web', 'docs');

            const result = await harness.run('init --non-interactive --bind web docs');

            expect(result.exitCode).toBe(0);
            expect(batches(server)).toHaveLength(1);
            expect(createdKeys(server)).toEqual([]);
            expect(result.stdout).toContain('Created and bound to the repository (2):');
          },
          TIMEOUT,
        );

        it(
          'binds every new root without a terminal even without --bind',
          async () => {
            const server = await startServer((s) => bindable(s));
            makeBindableRepository('web', 'docs');

            const result = await harness.run('init --non-interactive web docs');

            expect(result.exitCode).toBe(0);
            expect(batches(server)).toHaveLength(1);
            expect(createdKeys(server)).toEqual([]);
            expect(result.stdout).toContain('Created and bound to the repository (2):');
          },
          TIMEOUT,
        );

        it(
          'reports which projects were created and which failed, and keeps the created ones',
          async () => {
            makeBindableRepository('web', 'docs');
            const server = await startServer((s) =>
              bindable(s).withMonorepoProvisionRefusal(
                generatedKey('docs', GITHUB_REMOTE),
                'key is reserved',
              ),
            );

            const session = harness.runInteractive('init web docs');
            await session.accept('Bind the 2 new projects');
            await session.decline(INTEGRATE_PROMPT);
            const result = await session.waitFinish();

            expect(result.exitCode).toBe(0);
            expect(batches(server)).toHaveLength(1);
            expect(result.stdout).toContain('Created and bound to the repository (1):');
            expect(result.stdout).toContain('Failed (1):');
            expect(result.stdout).toContain('docs: ');
            expect(result.stdout).toContain('key is reserved');
            expect(linkedRoots()).toMatchObject([
              { path: 'web', projectKey: generatedKey('web', GITHUB_REMOTE) },
            ]);
          },
          TIMEOUT,
        );

        it(
          'adds the new folders to a repository that already has a bound project',
          async () => {
            const server = await startServer((s) =>
              s
                .withOrganizations([
                  { key: ORG, name: ORG, alm: { key: 'github' }, actions: { admin: true } },
                ])
                .withDopRepositories(ORG, [
                  {
                    id: 'repo-1',
                    name: 'repository',
                    slug: 'example/repository',
                    boundProjectIds: ['id-existing'],
                    importedInCurrentOrg: true,
                  },
                ]),
            );
            makeBindableRepository('web', 'docs');

            const session = harness.runInteractive('init web docs');
            await session.accept('Bind the 2 new projects');
            await session.decline(INTEGRATE_PROMPT);
            const result = await session.waitFinish();

            expect(result.exitCode).toBe(0);
            expect(batches(server)).toHaveLength(1);
            expect(result.stdout).toContain('Created and bound to the repository (2):');
            expect(linkedRoots()).toMatchObject([
              { path: 'web', projectKey: generatedKey('web', GITHUB_REMOTE) },
              { path: 'docs', projectKey: generatedKey('docs', GITHUB_REMOTE) },
            ]);
          },
          TIMEOUT,
        );

        it(
          'lists every new folder as failed when the repository cannot be imported',
          async () => {
            const server = await startServer((s) =>
              s
                .withOrganizations([
                  { key: ORG, name: ORG, alm: { key: 'github' }, actions: { admin: true } },
                ])
                .withDopRepositories(ORG, []),
            );
            makeBindableRepository('web', 'docs');

            const session = harness.runInteractive('init web docs');
            await session.accept('Bind the 2 new projects');
            await session.decline(INTEGRATE_PROMPT);
            const result = await session.waitFinish();

            expect(result.exitCode).toBe(0);
            expect(batches(server)).toHaveLength(0);
            expect(createdKeys(server)).toEqual([]);
            expect(result.stdout).toContain('Failed (2):');
            expect(result.stdout).toContain('not found');
            expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
          },
          TIMEOUT,
        );

        it(
          'fails the new folders, creating nothing, when the user declines binding',
          async () => {
            const server = await startServer((s) => bindable(s));
            makeBindableRepository('web', 'docs');

            const session = harness.runInteractive('init web docs');
            await session.decline('Bind the 2 new projects');
            await session.decline(INTEGRATE_PROMPT);
            const result = await session.waitFinish();

            expect(result.stdout).toContain('web: No project was linked or created');
            expect(result.stdout).toContain('docs: No project was linked or created');
            expect(result.stdout).toContain(
              'Name an existing project with sonar init web=<project key>, or use --bind.',
            );
            expect(result.stdout).not.toContain('--root');
            expect(batches(server)).toHaveLength(0);
            expect(createdKeys(server)).toEqual([]);
          },
          TIMEOUT,
        );

        it(
          'links existing generated projects under --bind without creating projects',
          async () => {
            makeBindableRepository('web', 'docs');
            // The key depends on the remote, so the repository must exist before it is generated.
            const server = await startServer((s) =>
              bindable(
                s
                  .withProject(generatedKey('web', GITHUB_REMOTE))
                  .withProject(generatedKey('docs', GITHUB_REMOTE)),
              ),
            );

            const session = harness.runInteractive('init --bind web docs');
            await session.decline(INTEGRATE_PROMPT);
            const result = await session.waitFinish();

            expect(result.exitCode).toBe(0);
            expect(linkedRoots()).toMatchObject([
              { path: 'web', projectKey: generatedKey('web', GITHUB_REMOTE) },
              { path: 'docs', projectKey: generatedKey('docs', GITHUB_REMOTE) },
            ]);
            expect(createdKeys(server)).toEqual([]);
            expect(batches(server)).toHaveLength(0);
          },
          TIMEOUT,
        );

        it(
          'creates nothing in a dry run and previews the bound projects',
          async () => {
            const server = await startServer((s) => bindable(s));
            makeBindableRepository('web', 'docs');

            const session = harness.runInteractive('init --dry-run web docs');
            await session.accept('Bind the 2 new projects');
            const result = await session.waitFinish();

            expect(result.exitCode).toBe(0);
            expect(result.stdout).toMatch(
              /Would create project '.+' for web, bound to the repository/,
            );
            expect(result.stdout).toMatch(
              /Would create project '.+' for docs, bound to the repository/,
            );
            expect(result.stdout.trimEnd().split('\n').at(-1)).toContain(
              'Dry run complete. Nothing was changed.',
            );
            expect(batches(server)).toHaveLength(0);
            expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
          },
          TIMEOUT,
        );
      });

      describe('a generated key that names an existing project', () => {
        it(
          'maps each existing project without asking with --bind',
          async () => {
            await startServer((s) =>
              s.withProject(generatedKey('web')).withProject(generatedKey('docs')),
            );
            makeRepository('web', 'docs');

            const session = harness.runInteractive('init --bind web docs');
            await session.decline(INTEGRATE_PROMPT);
            const result = await session.waitFinish();

            expect(result.exitCode).toBe(0);
            expect(linkedRoots()).toMatchObject([
              { path: 'web', projectKey: generatedKey('web') },
              { path: 'docs', projectKey: generatedKey('docs') },
            ]);
          },
          TIMEOUT,
        );

        it(
          'fails the folders, creating nothing, when the user declines the existing projects',
          async () => {
            const server = await startServer((s) =>
              s.withProject(generatedKey('web')).withProject(generatedKey('docs')),
            );
            makeRepository('web', 'docs');

            const session = harness.runInteractive('init web docs');
            for (let i = 0; i < 2; i++) {
              await session.decline('Link this directory to it?');
              await session.decline('another existing project');
            }
            await session.decline(INTEGRATE_PROMPT);
            const result = await session.waitFinish();

            expect(result.stdout).toContain('web: No project was linked or created');
            expect(result.stdout).toContain('docs: No project was linked or created');
            // The projects already exist, so creating them is not an option.
            expect(result.stdout).not.toContain('or use --bind');
            expect(createdKeys(server)).toEqual([]);
            expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
          },
          TIMEOUT,
        );

        it(
          'maps it without a terminal, along with a root named with its key',
          async () => {
            const server = await startServer((s) =>
              s.withProject(generatedKey('web')).withProject('api-key'),
            );
            makeRepository('api', 'web');

            const result = await harness.run('init --non-interactive web api=api-key');

            expect(result.exitCode).toBe(0);
            expect(createdKeys(server)).toEqual([]);
            const roots = linkedRoots() as { path: string; projectKey: string }[];
            expect(roots.map(({ path, projectKey }) => `${path}=${projectKey}`).sort()).toEqual([
              'api=api-key',
              `web=${generatedKey('web')}`,
            ]);
          },
          TIMEOUT,
        );

        it(
          'links generated and explicit existing projects with --bind without a terminal',
          async () => {
            const server = await startServer((s) =>
              s.withProject(generatedKey('web')).withProject('api-key'),
            );
            makeRepository('api', 'web');

            const result = await harness.run('init --non-interactive --bind web api=api-key');

            const output = result.stdout + result.stderr;
            expect(result.exitCode).toBe(0);
            expect(output).not.toContain('--root');
            expect(createdKeys(server)).toEqual([]);
            expect(linkedRoots()).toMatchObject([
              { path: 'web', projectKey: generatedKey('web') },
              { path: 'api', projectKey: 'api-key' },
            ]);
          },
          TIMEOUT,
        );
      });

      it(
        'with --bind and no remote stops before linking anything when a folder needs a new project',
        async () => {
          const server = await startServer((s) => s.withProject(generatedKey('web')));
          makeRepository('web', 'docs');

          const result = await harness.run('init --non-interactive --bind web docs');

          const output = result.stdout + result.stderr;
          expect(output.match(/--bind is unavailable:/g)).toHaveLength(2);
          expect(createdKeys(server)).toEqual([]);
          expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
        },
        TIMEOUT,
      );

      it.each([false, true])(
        'warns that --bind has no effect with a folder named with its key (dry run: %s)',
        async (dryRun) => {
          await startServer((s) => s.withProject('api-key'));
          makeRepository('api');

          const result = await harness.run(
            `init --non-interactive --bind api=api-key ${dryRun ? '--dry-run' : ''}`,
          );

          expect(result.exitCode).toBe(0);
          expect(result.stdout + result.stderr).toContain(
            '--bind will not create a project: api=api-key names an existing project to link.',
          );
          if (dryRun) {
            expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
          } else {
            expect(linkedRoots()).toMatchObject([{ path: 'api', projectKey: 'api-key' }]);
          }
        },
        TIMEOUT,
      );

      it(
        'rejects a path that is not a directory of the repository before touching anything',
        async () => {
          const server = await startServer(() => {});
          makeRepository('api');

          const result = await harness.run('init --non-interactive api=api-key missing=web-key');

          expect(result.exitCode).toBe(2);
          expect(result.stdout + result.stderr).toContain("Folder 'missing' does not exist.");
          expect(createdKeys(server)).toEqual([]);
          expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
        },
        TIMEOUT,
      );

      it(
        'refuses an explicit missing project key',
        async () => {
          await startServer(() => {});
          makeRepository('api');

          const result = await harness.run('init --non-interactive api=api-key');

          expect(result.exitCode).toBe(2);
          expect(result.stdout + result.stderr).toContain('Project api-key not found.');
        },
        TIMEOUT,
      );
    });
  });
  describe('folder picker', () => {
    beforeEach(() => {
      harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });
      initGitRepo(harness.cwd.path);
      harness.cwd.writeFile('services/api/package.json', '{}');
      harness.cwd.writeFile('web/package.json', '{}');
    });

    function linkedPaths(): string[][] {
      const config = harness.cwd.file('.sonar-config.json').asJson() as {
        projects: { projectKey: string; path: string }[];
      };
      return config.projects.map(({ projectKey, path }) => [projectKey, path]);
    }

    /** Waits for the folder question, answers 'Choose another' and opens the tree. */
    async function openTree(session: ReturnType<typeof harness.runInteractive>) {
      await session.waitText('Choose another');
      session.keyDown();
      session.keyEnter();
      await session.waitText('Choose the project folders');
    }

    /** Ticks the folder `name` found by search, then clears the search; `selected` is the count so far. */
    async function tick(
      session: ReturnType<typeof harness.runInteractive>,
      name: string,
      selected: number,
    ) {
      session.write(name);
      await session.waitText('1 match');
      session.keyTab();
      await session.waitText(`${selected} selected`);
      session.write('\x7f'.repeat(name.length));
    }

    it(
      'asks which folder to link only after the user agrees to link, and merges it into the existing links',
      async () => {
        const serverUrl = await signInToCloud((server) =>
          server.withGitRemoteBinding(GITHUB_REMOTE, 'bound_project').withProject('bound_project'),
        );
        git(['remote', 'add', 'origin', GITHUB_REMOTE], harness.cwd.path);
        harness.cwd.writeFile(
          '.sonar-config.json',
          JSON.stringify({
            project: { projectKey: 'mapped', serverUrl, organization: ORG, path: 'services/api' },
          }),
        );

        const session = harness.runInteractive('init');
        await session.waitText('Link this directory');
        expect(session.output()).not.toContain('Choose the folder to link');
        session.keyEnter();
        await openTree(session);
        await tick(session, 'web', 1);
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(linkedPaths()).toEqual([
          ['mapped', 'services/api'],
          ['bound_project', 'web'],
        ]);
      },
      TIMEOUT,
    );

    it(
      'creates nothing when the tree is cancelled after agreeing to link',
      async () => {
        await signInToCloud((cloud) =>
          cloud.withGitRemoteBinding(GITHUB_REMOTE, 'bound_project').withProject('bound_project'),
        );
        git(['remote', 'add', 'origin', GITHUB_REMOTE], harness.cwd.path);

        const session = harness.runInteractive('init');
        await session.accept('Link this directory');
        await openTree(session);
        session.keyCtrlC();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).not.toContain('Folder selection cancelled');
        expect(result.stdout).not.toContain('Created project');
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'skips the tree with an explicit folder and project key',
      async () => {
        await signInToCloud((server) => server.withProject('web-key'));

        const session = harness.runInteractive('init web=web-key');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).not.toContain('Choose the project folders');
        expect(result.stdout).not.toContain('Choose the folder to link');
      },
      TIMEOUT,
    );

    it(
      'fails with the onboarding cancelled message, without writing the configuration, when the tree is cancelled',
      async () => {
        await signInToCloud(withImportableRepo('github', 'example/repository'));
        git(['remote', 'add', 'origin', GITHUB_REMOTE], harness.cwd.path);

        const session = harness.runInteractive('init');
        await session.waitText('Set up several projects in this repo');
        session.keyDown();
        session.keyEnter();
        await session.waitText('Choose the project folders');
        session.keyCtrlC();
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(1);
        expect(result.stdout + result.stderr).toContain('Onboarding cancelled.');
        expect(result.stdout + result.stderr).not.toContain('Folder selection cancelled');
        expect(result.stdout).not.toContain(INTEGRATE_PROMPT);
        expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'keeps the tree open until a folder is ticked after choosing several projects',
      async () => {
        await signInToCloud(withImportableRepo('github', 'example/repository'));
        git(['remote', 'add', 'origin', GITHUB_REMOTE], harness.cwd.path);

        const session = harness.runInteractive('init');
        await session.waitText('Set up several projects in this repo');
        session.keyDown();
        session.keyEnter();
        await session.waitText('Choose the project folders');
        session.keyEnter();
        await session.waitText('Select at least one with Tab.');
        session.keyCtrlC();
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(1);
        expect(result.stdout + result.stderr).toContain('Onboarding cancelled.');
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'does not prompt for folders without a terminal',
      async () => {
        await signInToCloud(() => {});

        const result = await harness.run('init --non-interactive');

        expect(result.stdout + result.stderr).not.toContain('Choose the folder to link');
        expect(result.stdout + result.stderr).not.toContain('Choose the project folders');
      },
      TIMEOUT,
    );
  });

  describe('creating a project without repository binding is not supported', () => {
    function createRequests(server: FakeSonarQubeServer) {
      return server.getRecordedRequests().filter((r) => r.path === '/api/projects/create');
    }

    async function startServer() {
      const server = await newCloudServer().start();
      harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
      return server;
    }

    it(
      'leaves the creation and first-analysis options out of the help',
      async () => {
        const result = await harness.run('init --help');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toMatch(/links\s+an\s+existing\s+SonarQube\s+project/);
        expect(result.stdout).toContain('--dry-run');
        for (const option of [
          '--create',
          '--project',
          '--name',
          '--visibility',
          '--scan',
          '--scanner-property',
          '--verbose',
          '--detach',
        ]) {
          expect(result.stdout).not.toContain(option);
        }
      },
      TIMEOUT,
    );

    it(
      'asks for --link without a terminal, and creates nothing',
      async () => {
        const server = await startServer();
        initGitRepo(harness.cwd.path);

        const result = await harness.run('init --non-interactive');

        expect(result.exitCode).toBe(2);
        const output = result.stdout + result.stderr;
        expect(output).toContain("Run 'sonar init' again with --link <key>.");
        expect(output).not.toContain('--create');
        expect(createRequests(server)).toEqual([]);
        expect(harness.cwd.exists('.sonar-config.json')).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'ends without creating a project when the user declines to bind the repository',
      async () => {
        const server = await startServer();
        withRemote(GITHUB_REMOTE);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });

        const session = harness.runInteractive('init');
        await session.waitText('How do you want to set up this repo');
        session.keyDown();
        session.keyDown();
        session.keyEnter();
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).toContain(
          'Creating a project without repository binding is not supported.',
        );
        expect(result.stdout).toContain(
          "Run 'sonar init' again when you're ready to set up a project",
        );
        expect(result.stdout.trimEnd().split('\n').at(-1)).toContain(
          'Setup stopped. No project was set up.',
        );
        expect(result.stdout + result.stderr).not.toContain('Project name');
        expect(createRequests(server)).toEqual([]);
      },
      TIMEOUT,
    );

    it(
      'ends without claiming no project exists when the user declines the bound project',
      async () => {
        const server = await newCloudServer()
          .withGitRemoteBinding(GITHUB_REMOTE, 'bound_project')
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);
        withRemote(GITHUB_REMOTE);
        harness.withExtraEnv({ SONARQUBE_CLI_MOCK_TTY: 'true' });

        const session = harness.runInteractive('init');
        await session.decline('Link this directory to it?');
        await session.decline('another existing project');
        await session.decline(INTEGRATE_PROMPT);
        const result = await session.waitFinish();

        expect(result.exitCode).toBe(0);
        const output = result.stdout + result.stderr;
        expect(output).toContain('Setup stopped. No project was set up.');
        expect(output).not.toContain('No SonarQube project exists');
        expect(createRequests(server)).toEqual([]);
      },
      TIMEOUT,
    );

    it(
      'reports folders without a project as failed instead of creating them',
      async () => {
        const server = await startServer();
        initGitRepo(harness.cwd.path);
        harness.cwd.writeFile('web/.keep', '');
        harness.cwd.writeFile('docs/.keep', '');

        const result = await harness.run('init --non-interactive web docs');

        const output = result.stdout + result.stderr;
        expect(output).toContain(
          'creating one without repository binding is not supported. Name an existing project with sonar init web=<project key>.',
        );
        expect(output).not.toContain('--root');
        expect(createRequests(server)).toEqual([]);
      },
      TIMEOUT,
    );
  });
});
