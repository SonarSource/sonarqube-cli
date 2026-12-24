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

import type { AuthConnection } from '@/core/state/state.ts';

import { TestHarness } from '../../integration/harness';
import {
  createProject,
  deleteProject,
  randomToken,
  STAGING_REGIONS,
  stagingConfig,
  temporaryProjectKey,
  waitUntilSearchable,
} from '../_common/staging';

const TIMEOUT_MS = 60_000;

/** The organization of the SonarLint Core tests, which the test account does not belong to. */
const FOREIGN_ORG = 'sonarlint-it';

for (const region of STAGING_REGIONS) {
  const cfg = stagingConfig(region);
  const secondCfg = { ...cfg, org: cfg.secondOrg };

  describe.skipIf(!cfg.hasCredentials)(`staging auth org (${region})`, () => {
    let harness: TestHarness;

    beforeEach(async () => {
      harness = await TestHarness.create();
      const login = await harness.runWithStdin(
        `auth login --with-token --server ${cfg.serverUrl} --org ${cfg.org}`,
        `${cfg.token}\n`,
      );
      expect(login.exitCode, login.stderr).toBe(0);
    }, TIMEOUT_MS);

    afterEach(async () => {
      await harness?.dispose();
    });

    function savedOrganizations() {
      const { connections } = harness.stateJsonFile.asJson().auth as {
        connections: AuthConnection[];
      };
      return connections.map((connection) => connection.orgKey);
    }

    describe('with a project in each organization', () => {
      const searchTerm = randomToken();
      const projects = [
        { config: cfg, key: temporaryProjectKey('org-first', searchTerm) },
        { config: secondCfg, key: temporaryProjectKey('org-second', searchTerm) },
      ];

      beforeEach(async () => {
        for (const { config, key } of projects) {
          await createProject(config, key);
        }
        await Promise.all(projects.map(({ config, key }) => waitUntilSearchable(config, [key])));
      }, TIMEOUT_MS);

      afterEach(async () => {
        for (const { config, key } of projects) {
          await deleteProject(config, key).catch((error) => {
            console.warn(`[staging-auth-org] teardown failed for project ${key}: ${error}`);
          });
        }
      }, TIMEOUT_MS);

      async function listProjectKeys() {
        const result = await harness.run(`list projects --query ${searchTerm}`);
        expect(result.exitCode, result.stderr).toBe(0);
        const listed = JSON.parse(result.stdout) as { projects: Array<{ key: string }> };
        return listed.projects.map((project) => project.key);
      }

      it(
        'runs later commands against the organization it switched to',
        async () => {
          const [first, second] = projects;
          expect(await listProjectKeys()).toEqual([first.key]);

          const switched = await harness.run(`auth org ${cfg.secondOrg}`);
          expect(switched.exitCode, switched.stderr).toBe(0);
          expect(switched.stdout).toContain(`Switched to organization: ${cfg.secondOrg}`);
          expect(savedOrganizations()).toEqual([cfg.secondOrg]);
          expect(await listProjectKeys()).toEqual([second.key]);
        },
        TIMEOUT_MS,
      );
    });

    it(
      'refuses an organization the account does not belong to and keeps the current one',
      async () => {
        const refused = await harness.run(`auth org ${FOREIGN_ORG}`);

        expect(refused.exitCode).toBe(1);
        expect(refused.stderr).toContain(`You are not a member of organization '${FOREIGN_ORG}'.`);
        expect(savedOrganizations()).toEqual([cfg.org]);
      },
      TIMEOUT_MS,
    );
  });
}
