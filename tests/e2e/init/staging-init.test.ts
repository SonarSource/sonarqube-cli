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

import { realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { generateProjectProposal } from '@/commands/init/key-proposal.ts';

import { TestHarness } from '../../integration/harness';
import { git, initGitRepo } from '../../integration/specs/hook/git-test-helpers.ts';
import {
  createProject,
  deleteProject,
  STAGING_REGIONS,
  stagingConfig,
  uniqueProjectKey,
} from '../_common/staging';

const HOOK_TIMEOUT_MS = 30_000;
const TEST_TIMEOUT_MS = 120_000;
const CONFIG_FILE = '.sonar-config.json';
// A real repository: --bind provisions the project through the organization's DevOps binding.
const BIND_REMOTE = 'https://github.com/SonarQubeIDE-IT-Tests/sonar-angular-exercise.git';
// A repository with several project folders, for binding a monorepo.
const MONOREPO_REMOTE = 'https://github.com/SonarQubeIDE-IT-Tests/sonar-training-examples.git';
// The only staging organization linked to GitHub, which --bind needs to create a project.
const BIND_ORG = 'sonarqubeide-it-tests';

for (const region of STAGING_REGIONS) {
  const cfg = stagingConfig(region);
  const bindCfg = {
    ...cfg,
    org: BIND_ORG,
    cliEnv: { ...cfg.cliEnv, SONARQUBE_CLI_ORG: BIND_ORG },
  };

  describe.skipIf(!cfg.hasCredentials)(`staging init (${region})`, () => {
    let harness: TestHarness;
    let projectKeys: string[];
    let boundProjectKeys: string[];

    beforeEach(async () => {
      harness = await TestHarness.create();
      initGitRepo(harness.cwd.path);
      projectKeys = [];
      boundProjectKeys = [];
    }, HOOK_TIMEOUT_MS);

    afterEach(async () => {
      const toDelete = [
        ...projectKeys.map((key) => ({ cfg, key })),
        ...boundProjectKeys.map((key) => ({ cfg: bindCfg, key })),
      ];
      for (const { cfg: target, key: projectKey } of toDelete) {
        await deleteProject(target, projectKey).catch((error) => {
          console.warn(`[staging-init] teardown failed for project ${projectKey}: ${error}`);
        });
      }
      await harness?.dispose();
    }, HOOK_TIMEOUT_MS);

    async function newProject(): Promise<string> {
      const projectKey = uniqueProjectKey('sonarqube-cli-its-init');
      // Track before creating so a half-created project is still cleaned up.
      projectKeys.push(projectKey);
      await createProject(cfg, projectKey);
      return projectKey;
    }

    /** Runs the CLI signed in through environment variables, as agents and CI do. */
    function runWithEnv(command: string, target = cfg) {
      return harness.run(command, { extraEnv: target.cliEnv });
    }

    /**
     * `cliEnv` points the Cloud URL override at staging, so the CLI records the region instead of
     * a server URL; only a saved sign-in (no override, scenario 7) records `serverUrl`.
     */
    const envConnection = { region: cfg.region, organization: cfg.org };

    /** Keys of the organization's projects whose key is exactly `key`, to prove init created none. */
    async function projectKeysMatching(key: string, target = cfg): Promise<string[]> {
      const result = await runWithEnv(`list projects --query ${key}`, target);
      expect(result.exitCode).toBe(0);
      const { projects } = JSON.parse(result.stdout) as { projects: Array<{ key: string }> };
      // The server's query is a fuzzy token match, so it also returns unrelated sibling projects.
      return projects
        .map((project) => project.key)
        .filter((projectKey) => projectKey === key)
        .sort();
    }

    /**
     * Queues the projects init mapped for deletion and returns their keys. Tolerates a missing or
     * unparseable config, so a failed run never throws before the cleanup list is filled.
     */
    function trackBoundProjects(): string[] {
      let keys: string[] = [];
      try {
        if (harness.cwd.exists(CONFIG_FILE)) {
          const config = harness.cwd.file(CONFIG_FILE).asJson() as {
            project?: { projectKey?: string };
            projects?: Array<{ projectKey?: string }>;
          };
          keys = [config.project, ...(config.projects ?? [])].flatMap((entry) =>
            entry?.projectKey ? [entry.projectKey] : [],
          );
        }
      } catch {
        // Nothing readable to track; the test's own assertions report the failure.
      }
      boundProjectKeys.push(...keys);
      return keys;
    }

    /** Binds the repository in the bound organization and tracks the project init created, if any. */
    async function bindRepository(remote = BIND_REMOTE) {
      git(['remote', 'add', 'origin', remote], harness.cwd.path);
      const result = await runWithEnv('init --non-interactive --bind', bindCfg);
      const [created] = trackBoundProjects();
      return { result, created };
    }

    function configText(): string {
      return harness.cwd.file(CONFIG_FILE).asText();
    }

    it(
      'links an existing project with environment-variable sign-in',
      async () => {
        const projectKey = await newProject();

        const result = await runWithEnv(`init --non-interactive --link ${projectKey}`);

        expect(result.exitCode).toBe(0);
        expect(harness.cwd.file(CONFIG_FILE).asJson().project).toMatchObject({
          ...envConnection,
          projectKey,
        });
        expect(result.stdout).toContain(`Linked this directory to project '${projectKey}'`);
        expect(result.stdout).toContain('Project dashboard:');
        expect(result.stdout).toContain(`/project/overview?id=${projectKey}`);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'reports a second run on a linked folder as already set up and changes nothing',
      async () => {
        const projectKey = await newProject();
        const first = await runWithEnv(`init --non-interactive --link ${projectKey}`);
        expect(first.exitCode).toBe(0);
        const linked = configText();

        const result = await runWithEnv('init --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(`already linked to the SonarQube project '${projectKey}'`);
        expect(result.stdout).toContain('Already set up. Nothing changed.');
        expect(configText()).toBe(linked);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'previews the link on a dry run without writing the config',
      async () => {
        const projectKey = await newProject();

        const result = await runWithEnv(`init --dry-run --non-interactive --link ${projectKey}`);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('DRY RUN: no changes will be made');
        expect(result.stdout).toContain(
          `Would link this directory to the existing project '${projectKey}' in ${CONFIG_FILE}.`,
        );
        expect(result.stdout).toContain('Dry run complete. Nothing was changed.');
        expect(result.stdout).not.toContain('Linked this directory');
        expect(harness.cwd.exists(CONFIG_FILE)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'stops with a hint listing only valid options when a folder has no project and nothing can be asked',
      async () => {
        // Without a remote the key is derived from the directory, which init may resolve through a symlink.
        const generatedKeys = [
          ...new Set(
            [harness.cwd.path, realpathSync(harness.cwd.path)].map(
              (path) => generateProjectProposal(path, undefined, cfg.org).projectKey,
            ),
          ),
        ];
        // The exact-key query must find a project that exists, or "found nothing" proves nothing.
        const control = await newProject();
        expect(await projectKeysMatching(control)).toEqual([control]);

        const result = await runWithEnv('init --non-interactive');

        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain('No SonarQube project exists for this directory yet.');
        expect(result.stderr).toContain('Continuing needs an answer, and none can be asked.');
        expect(result.stderr).toContain("Run 'sonar init' again with --link <key>.");
        expect(result.stderr).not.toContain('--bind');
        expect(result.stdout).not.toContain('Created project');
        expect(harness.cwd.exists(CONFIG_FILE)).toBe(false);
        for (const key of generatedKeys) {
          expect(await projectKeysMatching(key)).toEqual([]);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'warns when the linked project no longer exists and leaves the config as it is',
      async () => {
        const missing = uniqueProjectKey('sonarqube-cli-its-never-created');
        harness.cwd.writeFile(
          CONFIG_FILE,
          JSON.stringify(
            { project: { ...envConnection, projectKey: missing, path: '.' } },
            null,
            2,
          ),
        );
        const linked = configText();

        const result = await runWithEnv('init --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(`${result.stdout}${result.stderr}`).toContain(
          `${CONFIG_FILE} links '${missing}', but no such project exists in organization ${cfg.org}.`,
        );
        expect(result.stderr).toContain("Relink with 'sonar link <project key>'");
        expect(result.stdout).not.toContain('Created project');
        expect(configText()).toBe(linked);
        expect(await projectKeysMatching(missing)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'creates a project bound to the repository with --bind and no prompts',
      async () => {
        git(['remote', 'add', 'origin', BIND_REMOTE], harness.cwd.path);

        const result = await runWithEnv('init --non-interactive --bind', bindCfg);

        // Track what init created before asserting, so a failed assertion still cleans up.
        const [created] = trackBoundProjects();

        // Comparing the output too makes a failure show why init stopped, not only the exit code.
        expect({ exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }).toEqual(
          { exitCode: 0, stdout: expect.any(String), stderr: expect.any(String) },
        );
        expect(created).toBeDefined();
        expect(harness.cwd.file(CONFIG_FILE).asJson().project).toMatchObject({
          region: cfg.region,
          organization: BIND_ORG,
          projectKey: created,
        });
        expect(result.stdout).toContain(`Created project '${created}'`);
        expect(result.stdout).toContain(`/project/overview?id=${created}`);
        // The project exists remotely, not only in the local config.
        expect(await projectKeysMatching(created, bindCfg)).toContain(created);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'reports a second run on a bound folder as already set up and creates nothing',
      async () => {
        const { result: first, created } = await bindRepository();
        expect(first.exitCode).toBe(0);
        expect(created).toBeDefined();
        const bound = configText();

        const result = await runWithEnv('init --non-interactive', bindCfg);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(`already linked to the SonarQube project '${created}'`);
        expect(result.stdout).toContain('Already set up. Nothing changed.');
        expect(configText()).toBe(bound);
        expect(await projectKeysMatching(created, bindCfg)).toEqual([created]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'links the existing project instead of creating a second one when --bind runs again',
      async () => {
        const { result: first, created } = await bindRepository();
        expect(first.exitCode).toBe(0);
        expect(created).toBeDefined();
        // A fresh clone of the same repository: no config, but the project is bound remotely.
        rmSync(join(harness.cwd.path, CONFIG_FILE));

        const result = await runWithEnv('init --non-interactive --bind', bindCfg);

        expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
          exitCode: 0,
          stderr: expect.stringContaining(
            `--bind did not create a project: '${created}' already exists`,
          ),
        });
        expect(result.stdout).not.toContain('Created project');
        expect(harness.cwd.file(CONFIG_FILE).asJson().project).toMatchObject({
          organization: BIND_ORG,
          projectKey: created,
        });
        expect(await projectKeysMatching(created, bindCfg)).toEqual([created]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'fails without creating a project when the repository cannot be imported',
      async () => {
        const missing = `sonarqube-cli-its-missing-${Math.floor(Math.random() * 0x7fffffff)}`;
        const remote = `https://github.com/SonarQubeIDE-IT-Tests/${missing}.git`;

        const { result, created } = await bindRepository(remote);

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toMatch(/cannot be imported|not found/i);
        expect(result.stdout).not.toContain('Created project');
        expect(created).toBeUndefined();
        expect(await projectKeysMatching(missing, bindCfg)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'tells how to link the organization when it is not linked to a DevOps platform',
      async () => {
        git(['remote', 'add', 'origin', BIND_REMOTE], harness.cwd.path);

        // The regular staging organization is deliberately left unlinked.
        const result = await runWithEnv('init --non-interactive --bind');

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(
          `Organization '${cfg.org}' is not linked to your DevOps platform`,
        );
        expect(result.stderr).toContain(`/organizations/${cfg.org}/edit?category=binding`);
        expect(result.stderr).toContain("run 'sonar init --bind' again");
        expect(result.stdout).not.toContain('Created project');
        expect(harness.cwd.exists(CONFIG_FILE)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'creates one project per named folder bound to the same repository with --bind',
      async () => {
        git(['remote', 'add', 'origin', MONOREPO_REMOTE], harness.cwd.path);
        harness.cwd.writeFile('angular/.keep', '');
        harness.cwd.writeFile('cpp-scan/.keep', '');

        const result = await runWithEnv('init angular cpp-scan --bind --non-interactive', bindCfg);

        // Track what init created before asserting, so a failed assertion still cleans up.
        trackBoundProjects();
        const mapped = harness.cwd.exists(CONFIG_FILE)
          ? (harness.cwd.file(CONFIG_FILE).asJson() as { projects: Array<Record<string, string>> })
              .projects
          : [];

        expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
          exitCode: 0,
          stderr: expect.any(String),
        });
        expect(mapped).toHaveLength(2);
        const byPath = Object.fromEntries(mapped.map((project) => [project.path, project]));
        for (const path of ['angular', 'cpp-scan']) {
          expect(byPath[path]).toMatchObject({
            region: cfg.region,
            organization: BIND_ORG,
          });
          expect(result.stdout).toContain(`Created project '${byPath[path].projectKey}'`);
        }
        expect(byPath.angular.projectKey).not.toBe(byPath['cpp-scan'].projectKey);
        // Both projects exist remotely, not only in the local config.
        for (const { projectKey } of mapped) {
          expect(await projectKeysMatching(projectKey, bindCfg)).toContain(projectKey);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'never creates a project for a folder whose named key does not exist, even with --bind',
      async () => {
        const missing = uniqueProjectKey('sonarqube-cli-its-never-created');
        git(['remote', 'add', 'origin', MONOREPO_REMOTE], harness.cwd.path);
        harness.cwd.writeFile('angular/.keep', '');

        const result = await runWithEnv(
          `init angular=${missing} --bind --non-interactive`,
          bindCfg,
        );

        expect(result.exitCode).not.toBe(0);
        expect(`${result.stdout}${result.stderr}`).toContain(`Project ${missing} not found.`);
        expect(result.stdout).not.toContain('Created project');
        expect(harness.cwd.exists(CONFIG_FILE)).toBe(false);
        expect(await projectKeysMatching(missing, bindCfg)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'maps each named folder to its project',
      async () => {
        const apiKey = await newProject();
        const webKey = await newProject();
        harness.cwd.writeFile('a/.keep', '');
        harness.cwd.writeFile('b/.keep', '');

        const result = await runWithEnv(`init a=${apiKey} b=${webKey} --non-interactive`);

        expect(result.exitCode).toBe(0);
        const { projects } = harness.cwd.file(CONFIG_FILE).asJson() as {
          projects: Array<Record<string, string>>;
        };
        expect(projects).toHaveLength(2);
        const byPath = Object.fromEntries(projects.map((project) => [project.path, project]));
        expect(byPath.a).toMatchObject({ ...envConnection, projectKey: apiKey });
        expect(byPath.b).toMatchObject({ ...envConnection, projectKey: webKey });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'links an existing project with a saved sign-in and no environment variables',
      async () => {
        const projectKey = await newProject();
        const login = await harness.runWithStdin(
          `auth login --with-token --server ${cfg.serverUrl} --org ${cfg.org}`,
          `${cfg.token}\n`,
        );
        expect(login.exitCode).toBe(0);

        const result = await harness.run(`init --non-interactive --link ${projectKey}`);

        expect(result.exitCode).toBe(0);
        expect(harness.cwd.file(CONFIG_FILE).asJson().project).toMatchObject({
          serverUrl: cfg.serverUrl,
          organization: cfg.org,
          projectKey,
        });
        expect(result.stdout).toContain(`Linked this directory to project '${projectKey}'`);
        expect(result.stdout).toContain('Project dashboard:');
      },
      TEST_TIMEOUT_MS,
    );
  });
}
