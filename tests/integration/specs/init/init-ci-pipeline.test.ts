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

// Integration tests for the CI pipeline `sonar init` writes on SonarQube Server.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { type FakeSonarQubeServerBuilder, TestHarness } from '../../harness';
import { commitFile, git, initGitRepo } from '../hook/git-test-helpers.ts';

const TOKEN = 'init-token';
const ORG = 'my-org';
const PROJECT = 'my-project';
const WORKFLOW = '.github/workflows/sonarqube.yml';
const GITLAB_CI = '.gitlab-ci.yml';
const LINK = `init --link ${PROJECT} --non-interactive`;
const TIMEOUT = { timeout: 30000 };

describe('sonar init: CI pipeline on SonarQube Server', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    git(['symbolic-ref', 'HEAD', 'refs/heads/main'], harness.cwd.path);
  });

  afterEach(async () => {
    await harness.dispose();
  });

  function withRemote(url: string) {
    git(['remote', 'add', 'origin', url], harness.cwd.path);
  }

  async function startServer(configure: (server: FakeSonarQubeServerBuilder) => void = () => {}) {
    const builder = harness.newFakeServer().withAuthToken(TOKEN).withProject(PROJECT);
    configure(builder);
    const server = await builder.start();
    harness.withAuth(server.baseUrl(), TOKEN);
    return server;
  }

  describe('on a GitHub repository', () => {
    beforeEach(() => {
      withRemote('https://github.com/example/repository.git');
      git(
        ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'],
        harness.cwd.path,
      );
    });

    it(
      'writes the analysis workflow for the linked project and says what is left to do',
      async () => {
        const server = await startServer();

        const result = await harness.run(LINK);

        expect(result.exitCode).toBe(0);
        const workflow = harness.cwd.file(WORKFLOW).asText();
        expect(workflow).toContain('SonarSource/sonarqube-scan-action');
        expect(workflow).toContain(`SONAR_HOST_URL: ${server.baseUrl()}`);
        expect(workflow).toContain(`sonar.projectKey=${PROJECT}`);
        expect(workflow).toContain('${{ secrets.SONAR_TOKEN }}');
        expect(workflow).toContain('- main');
        expect(workflow).not.toContain(TOKEN);
        expect(harness.cwd.file('.sonar-config.json').asText()).not.toContain(TOKEN);
        expect(result.stdout).toContain(`Created ${WORKFLOW}`);
        expect(result.stdout).toContain(`Generated ${WORKFLOW}`);
        expect(result.stdout).toContain(`CI analysis is configured in ${WORKFLOW}`);
        expect(result.stdout).toContain(`Commit .sonar-config.json and ${WORKFLOW}`);
        expect(result.stdout).not.toContain('Ask your SonarQube admin');
        expect(result.stdout).toContain(
          `Add a SonarQube analysis token as the repository secret SONAR_TOKEN, review ${WORKFLOW}, then commit and push it.`,
        );
      },
      TIMEOUT,
    );

    it(
      'writes the workflow for a project it binds to the repository',
      async () => {
        await startServer((server) =>
          server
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
        expect(harness.cwd.file(WORKFLOW).asText()).toContain(
          'sonar.projectKey=example_repository',
        );
      },
      TIMEOUT,
    );

    it(
      'writes nothing on SonarQube Cloud',
      async () => {
        const server = await harness
          .newFakeServer()
          .asSonarCloud()
          .withAuthToken(TOKEN)
          .withOrganizations([{ key: ORG, name: ORG, actions: { admin: true } }])
          .withProject(PROJECT)
          .start();
        harness.withAuth(server.recordedAuthServerUrl(), TOKEN, ORG);

        const result = await harness.run(LINK);

        expect(result.exitCode).toBe(0);
        expect(harness.cwd.file('.sonar-config.json').asText()).toContain(PROJECT);
        expect(harness.cwd.file(WORKFLOW).exists()).toBe(false);
        expect(result.stdout).not.toContain('CI pipeline');
      },
      TIMEOUT,
    );

    it(
      "triggers on the remote's default branch rather than the current one",
      async () => {
        git(['symbolic-ref', 'HEAD', 'refs/heads/feature'], harness.cwd.path);
        git(
          ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk'],
          harness.cwd.path,
        );
        await startServer();

        await harness.run(LINK);

        const workflow = harness.cwd.file(WORKFLOW).asText();
        expect(workflow).toContain('- trunk');
        expect(workflow).not.toContain('- feature');
      },
      TIMEOUT,
    );

    it(
      'skips the workflow when origin reports no default branch, whatever branch is checked out',
      async () => {
        git(['symbolic-ref', 'HEAD', 'refs/heads/feature'], harness.cwd.path);
        git(['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD'], harness.cwd.path);
        await startServer();

        const result = await harness.run(LINK);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(
          "No CI pipeline was generated: the default branch of 'origin' could not be determined.",
        );
        expect(harness.cwd.file(WORKFLOW).exists()).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'leaves the existing workflows as they are',
      async () => {
        const ci = 'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n';
        harness.cwd.writeFile('.github/workflows/ci.yml', ci);
        await startServer();

        const result = await harness.run(LINK);

        expect(result.exitCode).toBe(0);
        expect(harness.cwd.file('.github/workflows/ci.yml').asText()).toBe(ci);
        expect(harness.cwd.file(WORKFLOW).exists()).toBe(true);
      },
      TIMEOUT,
    );

    it.each([
      [
        'a workflow already has its file name',
        WORKFLOW,
        'name: Lint\non: [push]\n',
        `${WORKFLOW} already exists`,
      ],
      [
        'a workflow already runs an analysis',
        '.github/workflows/ci.yml',
        'steps:\n  - uses: SonarSource/sonarqube-scan-action@v5\n',
        'the repository already has a SonarQube analysis configuration',
      ],
      [
        'sonar-project.properties configures the analysis',
        'sonar-project.properties',
        'sonar.sources=src\n',
        'the repository already has a SonarQube analysis configuration',
      ],
    ])(
      'skips the workflow when %s',
      async (_case, path, content, reason) => {
        harness.cwd.writeFile(path, content);
        await startServer();

        const result = await harness.run(LINK);

        expect(result.exitCode).toBe(0);
        expect(harness.cwd.file(path).asText()).toBe(content);
        expect(result.stdout).toContain(`No CI pipeline was generated: ${reason}.`);
        if (path !== WORKFLOW) {
          expect(harness.cwd.file(WORKFLOW).exists()).toBe(false);
        }
      },
      TIMEOUT,
    );

    it(
      'skips a project that is already analyzed',
      async () => {
        await startServer((server) => server.withAnalyzedProjects([PROJECT]));

        const result = await harness.run(LINK);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(
          `No CI pipeline was generated: project '${PROJECT}' is already analyzed.`,
        );
        expect(harness.cwd.file(WORKFLOW).exists()).toBe(false);
      },
      TIMEOUT,
    );

    it(
      'lists the workflow without writing it on a dry run',
      async () => {
        await startServer();

        const result = await harness.run(`${LINK} --dry-run`);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(
          `Would create ${WORKFLOW} to run the SonarQube analysis in GitHub Actions.`,
        );
        expect(harness.cwd.file(WORKFLOW).exists()).toBe(false);
        // The workflow line belongs to the preview, before how to apply it and the last line.
        const lines = result.stdout.trimEnd().split('\n');
        const workflow = lines.findIndex((line) => line.includes(`Would create ${WORKFLOW}`));
        const apply = lines.findIndex((line) => line.includes('Run without --dry-run to apply'));
        expect(workflow).toBeGreaterThanOrEqual(0);
        expect(apply).toBeGreaterThan(workflow);
        expect(lines.at(-1)).toContain('Dry run complete. Nothing was changed.');
      },
      TIMEOUT,
    );

    it(
      'skips a project linked below the repository root',
      async () => {
        harness.cwd.writeFile('service/.keep', '');
        await startServer();

        const result = await harness.run(`${LINK} service`);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(
          'No CI pipeline was generated: the project is not at the root of the repository.',
        );
        expect(harness.cwd.file(WORKFLOW).exists()).toBe(false);
      },
      TIMEOUT,
    );
  });

  describe('on a GitLab repository', () => {
    beforeEach(() => {
      withRemote('https://gitlab.com/group/repository.git');
    });

    it(
      'creates the CI file with the analysis job',
      async () => {
        const server = await startServer();

        const result = await harness.run(LINK);

        expect(result.exitCode).toBe(0);
        const ci = harness.cwd.file(GITLAB_CI).asText();
        expect(ci).toContain('sonarqube-analysis:');
        expect(ci).toContain(`-Dsonar.projectKey=''${PROJECT}''`);
        expect(ci).toContain(`SONAR_HOST_URL: '${server.baseUrl()}'`);
        expect(ci).not.toContain(TOKEN);
        expect(result.stdout).toContain(`Created ${GITLAB_CI} with a SonarQube analysis job.`);
        expect(result.stdout).toContain('as the CI/CD variable SONAR_TOKEN');
      },
      TIMEOUT,
    );

    it(
      'appends the analysis job to the existing pipeline',
      async () => {
        const existing = 'stages:\n  - build\n  - test\n\nbuild:\n  stage: build\n  script: make\n';
        harness.cwd.writeFile(GITLAB_CI, existing);
        await startServer();

        const result = await harness.run(LINK);

        expect(result.exitCode).toBe(0);
        const ci = harness.cwd.file(GITLAB_CI).asText();
        expect(ci.startsWith(existing.trimEnd())).toBe(true);
        expect(ci).toContain('sonarqube-analysis:');
        expect(result.stdout).toContain(`Added a SonarQube analysis job to ${GITLAB_CI}.`);
      },
      TIMEOUT,
    );

    it(
      'skips a pipeline without a test stage for the job',
      async () => {
        const existing = 'stages:\n  - build\n\nbuild:\n  stage: build\n  script: make\n';
        harness.cwd.writeFile(GITLAB_CI, existing);
        await startServer();

        const result = await harness.run(LINK);

        expect(harness.cwd.file(GITLAB_CI).asText()).toBe(existing);
        expect(result.stdout).toContain(
          `No CI pipeline was generated: ${GITLAB_CI} defines no 'test' stage for the analysis job.`,
        );
      },
      TIMEOUT,
    );

    it(
      'skips a pipeline when sonar-project.properties configures the analysis',
      async () => {
        const existing = 'build:\n  stage: test\n  script: make\n';
        harness.cwd.writeFile(GITLAB_CI, existing);
        harness.cwd.writeFile('sonar-project.properties', 'sonar.sources=src\n');
        await startServer();

        const result = await harness.run(LINK);

        expect(harness.cwd.file(GITLAB_CI).asText()).toBe(existing);
        expect(result.stdout).toContain(
          'No CI pipeline was generated: the repository already has a SonarQube analysis configuration.',
        );
      },
      TIMEOUT,
    );

    it(
      'skips a repository that uses another CI system',
      async () => {
        harness.cwd.writeFile('Jenkinsfile', 'pipeline {}\n');
        await startServer();

        const result = await harness.run(LINK);

        expect(harness.cwd.file(GITLAB_CI).exists()).toBe(false);
        expect(result.stdout).toContain(
          'No CI pipeline was generated: the repository uses another CI system.',
        );
      },
      TIMEOUT,
    );
  });

  it(
    'recognizes a self-hosted GitLab by its CI file',
    async () => {
      withRemote('https://git.example.com/group/repository.git');
      harness.cwd.writeFile(GITLAB_CI, 'stages:\n  - test\n');
      await startServer();

      const result = await harness.run(LINK);

      expect(result.exitCode).toBe(0);
      expect(harness.cwd.file(GITLAB_CI).asText()).toContain('sonarqube-analysis:');
    },
    TIMEOUT,
  );

  it(
    'asks origin for its default branch when the clone recorded none',
    async () => {
      const remoteDir = mkdtempSync(join(tmpdir(), 'init-ci-origin-'));
      try {
        commitFile(harness.cwd.path, 'README.md', '# repository\n');
        git(['branch', 'trunk'], harness.cwd.path);
        const bare = join(remoteDir, 'origin.git');
        git(['clone', '--bare', harness.cwd.path, bare], remoteDir);
        git(['symbolic-ref', 'HEAD', 'refs/heads/trunk'], bare);
        withRemote(bare);
        git(['checkout', '-b', 'feature'], harness.cwd.path);
        harness.cwd.writeFile('.github/workflows/ci.yml', 'name: CI\non: [push]\n');
        await startServer();

        const result = await harness.run(LINK);

        expect(result.exitCode).toBe(0);
        const workflow = harness.cwd.file(WORKFLOW).asText();
        expect(workflow).toContain('- trunk');
        expect(workflow).not.toContain('- feature');
      } finally {
        rmSync(remoteDir, { recursive: true, force: true });
      }
    },
    TIMEOUT,
  );

  describe('final output without a generated pipeline', () => {
    beforeEach(() => {
      withRemote('https://dev.azure.com/example/project/_git/repository');
    });

    it(
      'points to the administrator and ends on the linked project',
      async () => {
        await startServer();

        const result = await harness.run(LINK);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Ask your SonarQube admin to add SonarQube analysis');
        expect(result.stdout).toContain('Commit .sonar-config.json.');
        expect(result.stdout.trim().split('\n').at(-1)).toContain(
          `Setup complete. Linked to ${PROJECT}.`,
        );
      },
      TIMEOUT,
    );

    it(
      'reports a repeated run as already set up',
      async () => {
        await startServer();
        await harness.run(LINK);

        const result = await harness.run('init --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(`already linked to the SonarQube project '${PROJECT}'`);
        expect(result.stdout).toContain('Ask your SonarQube admin to add SonarQube analysis');
        expect(result.stdout.trim().split('\n').at(-1)).toContain(
          'Already set up. Nothing changed.',
        );
      },
      TIMEOUT,
    );

    it(
      'fails without writing a mapping when the project does not exist on the server',
      async () => {
        await startServer();

        const result = await harness.run('init --link missing-project --non-interactive');

        expect(result.exitCode).not.toBe(0);
        expect(result.stdout + result.stderr).toContain('missing-project');
        expect(result.stdout).not.toContain('Setup complete');
        expect(harness.cwd.file('.sonar-config.json').exists()).toBe(false);
      },
      TIMEOUT,
    );
  });

  it(
    'says no pipeline can be generated for an Azure DevOps repository',
    async () => {
      withRemote('https://dev.azure.com/example/project/_git/repository');
      await startServer();

      const result = await harness.run(LINK);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        'No CI pipeline was generated: only GitHub Actions and GitLab CI pipelines can be generated.',
      );
    },
    TIMEOUT,
  );
});
