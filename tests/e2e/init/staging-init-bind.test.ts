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

import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { generateProjectProposal } from '@/commands/init/key-proposal.ts';

import { TestHarness } from '../../integration/harness';
import { git, initGitRepo } from '../../integration/specs/hook/git-test-helpers.ts';
import {
  acquireStagingLock,
  deleteProject,
  releaseStagingLock,
  STAGING_REGIONS,
  type StagingConfig,
  stagingConfig,
  type StagingLock,
  uniqueProjectKey,
} from '../_common/staging';

const HOOK_TIMEOUT_MS = 30_000;
const TEST_TIMEOUT_MS = 120_000;
// Waiting for another run's lock can take as long as that whole run.
const LOCK_TIMEOUT_MS = 16 * 60_000;
const CONFIG_FILE = '.sonar-config.json';
// A real repository: --bind provisions the project through the organization's DevOps binding.
const BIND_REMOTE = 'https://github.com/SonarQubeIDE-IT-Tests/sonar-angular-exercise.git';
// A repository with several project folders, for binding a monorepo.
const MONOREPO_REMOTE = 'https://github.com/SonarQubeIDE-IT-Tests/sonar-training-examples.git';
// The only staging organization linked to GitHub, which --bind needs to create a project.
const BIND_ORG = 'sonarqubeide-it-tests';

/*
 * `--bind` names its project after the organization and the repository, so every run binds the same
 * project. Runs in parallel (Linux and Windows jobs, other PRs) would link or delete each other's
 * project, so each region's tests hold a lock in the staging organization for their whole duration.
 */
for (const region of STAGING_REGIONS) {
  const cfg = stagingConfig(region);
  const bindCfg: StagingConfig = {
    ...cfg,
    org: BIND_ORG,
    cliEnv: { ...cfg.cliEnv, SONARQUBE_CLI_ORG: BIND_ORG },
  };

  describe.skipIf(!cfg.hasCredentials)(`staging init --bind (${region})`, () => {
    let harness: TestHarness;
    let boundProjectKeys: string[];
    let lock: StagingLock | undefined;

    beforeAll(async () => {
      lock = await acquireStagingLock(bindCfg, 'init-bind', { timeoutMs: LOCK_TIMEOUT_MS });
    }, LOCK_TIMEOUT_MS + HOOK_TIMEOUT_MS);

    afterAll(async () => {
      if (lock) {
        await releaseStagingLock(bindCfg, lock).catch((error) => {
          console.warn(`[staging-init-bind] could not release the lock: ${error}`);
        });
      }
    }, HOOK_TIMEOUT_MS);

    beforeEach(async () => {
      harness = await TestHarness.create();
      initGitRepo(harness.cwd.path);
      boundProjectKeys = [];
    }, HOOK_TIMEOUT_MS);

    afterEach(async () => {
      for (const projectKey of boundProjectKeys) {
        await deleteProject(bindCfg, projectKey).catch((error) => {
          console.warn(`[staging-init-bind] teardown failed for project ${projectKey}: ${error}`);
        });
      }
      await harness?.dispose();
    }, HOOK_TIMEOUT_MS);

    /** Runs the CLI signed in through environment variables, as agents and CI do. */
    function runWithEnv(command: string, target: StagingConfig = bindCfg) {
      return harness.run(command, { extraEnv: target.cliEnv });
    }

    /** Keys of the organization's projects whose key is exactly `key`. */
    async function projectKeysMatching(key: string): Promise<string[]> {
      const result = await runWithEnv(`list projects --query ${key}`);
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
      const result = await runWithEnv('init --non-interactive --bind');
      const [created] = trackBoundProjects();
      return { result, created };
    }

    function configText(): string {
      return harness.cwd.file(CONFIG_FILE).asText();
    }

    /**
     * A monorepo root's key comes from `generateProjectProposal`, so it is known before init runs.
     * Queuing it first deletes the project even when the run dies before writing the config, and
     * clears one left by an earlier run that did. The lock makes that safe.
     */
    async function expectMonorepoKeys(folders: string[]): Promise<string[]> {
      const keys = folders.map(
        (folder) =>
          generateProjectProposal(join(harness.cwd.path, folder), MONOREPO_REMOTE, BIND_ORG)
            .projectKey,
      );
      for (const key of keys) {
        await deleteProject(bindCfg, key).catch(() => undefined);
      }
      boundProjectKeys.push(...keys);
      return keys;
    }

    it(
      'creates a project bound to the repository with --bind and no prompts',
      async () => {
        git(['remote', 'add', 'origin', BIND_REMOTE], harness.cwd.path);

        const result = await runWithEnv('init --non-interactive --bind');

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
        expect(await projectKeysMatching(created)).toContain(created);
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

        const result = await runWithEnv('init --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(`already linked to the SonarQube project '${created}'`);
        expect(result.stdout).toContain('Already set up. Nothing changed.');
        expect(configText()).toBe(bound);
        expect(await projectKeysMatching(created)).toEqual([created]);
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

        const result = await runWithEnv('init --non-interactive --bind');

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
        expect(await projectKeysMatching(created)).toEqual([created]);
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
        expect(result.stderr).toMatch(new RegExp(`Repository not found in .+: .*${missing}`));
        expect(result.stdout).not.toContain('Created project');
        expect(created).toBeUndefined();
        expect(await projectKeysMatching(missing)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'tells how to link the organization when it is not linked to a DevOps platform',
      async () => {
        git(['remote', 'add', 'origin', BIND_REMOTE], harness.cwd.path);

        // The regular staging organization is deliberately left unlinked.
        const result = await runWithEnv('init --non-interactive --bind', cfg);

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
        await expectMonorepoKeys(['angular', 'cpp-scan']);

        const result = await runWithEnv('init angular cpp-scan --bind --non-interactive');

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
          expect(await projectKeysMatching(projectKey)).toContain(projectKey);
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

        expect(result.exitCode).toBe(2);
        expect(`${result.stdout}${result.stderr}`).toContain(`Project ${missing} not found.`);
        expect(result.stdout).not.toContain('Created project');
        expect(harness.cwd.exists(CONFIG_FILE)).toBe(false);
        expect(await projectKeysMatching(missing)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );
  });
}
