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

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import type { ProjectsSearchResponse } from '@/core/server/types.ts';

import { TestHarness } from '../../integration/harness';
import {
  createProject,
  deleteProject,
  STAGING_REGIONS,
  stagingConfig,
  waitUntilSearchable,
} from '../_common/staging';

const TIMEOUT_MS = 60_000;

interface ListedProjects {
  projects: Array<{ key: string; name: string }>;
  paging: ProjectsSearchResponse['paging'] & { hasNextPage: boolean };
}

function randomToken(): string {
  return crypto.randomUUID().replaceAll('-', '');
}

for (const region of STAGING_REGIONS) {
  const cfg = stagingConfig(region);

  describe.skipIf(!cfg.hasCredentials)(`staging list projects (${region})`, () => {
    // The server's search is fuzzy, so only a random token keeps projects of parallel runs out.
    const searchTerm = randomToken();
    const projectKeys = ['a', 'b', 'c'].map(
      (suffix) => `sonarqube-cli-its-list-${searchTerm}-${suffix}`,
    );
    let harness: TestHarness;

    beforeAll(async () => {
      for (const projectKey of projectKeys) {
        await createProject(cfg, projectKey);
      }
      await waitUntilSearchable(cfg, projectKeys);
    }, TIMEOUT_MS);

    afterAll(async () => {
      for (const projectKey of projectKeys) {
        await deleteProject(cfg, projectKey).catch((error) => {
          console.warn(`[staging-list-projects] teardown failed for ${projectKey}: ${error}`);
        });
      }
    }, TIMEOUT_MS);

    beforeEach(async () => {
      harness = await TestHarness.create();
    });

    afterEach(async () => {
      await harness?.dispose();
    });

    async function listProjects(args = ''): Promise<ListedProjects> {
      const result = await harness.run(`list projects ${args}`.trim(), { extraEnv: cfg.cliEnv });
      expect(result.exitCode, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as ListedProjects;
    }

    it(
      'lists the projects of the organization without a query',
      async () => {
        const { projects } = await listProjects('--page-size 500');

        const keys = projects.map((project) => project.key);
        for (const projectKey of projectKeys) {
          expect(keys).toContain(projectKey);
        }
      },
      TIMEOUT_MS,
    );

    it(
      'lists only the projects that match the query',
      async () => {
        const { projects, paging } = await listProjects(`--query ${searchTerm}`);

        const byKey = [...projects].sort((a, b) => a.key.localeCompare(b.key));
        expect(byKey).toEqual(projectKeys.map((key) => ({ key, name: key })));
        expect(paging).toMatchObject({ total: 3, hasNextPage: false });
      },
      TIMEOUT_MS,
    );

    it(
      'returns no projects when nothing matches the query',
      async () => {
        const { projects, paging } = await listProjects(`--query ${randomToken()}`);

        expect(projects).toEqual([]);
        expect(paging).toMatchObject({ total: 0, hasNextPage: false });
      },
      TIMEOUT_MS,
    );

    it(
      'returns every matching project exactly once across pages',
      async () => {
        const first = await listProjects(`--query ${searchTerm} --page-size 2 --page 1`);
        const second = await listProjects(`--query ${searchTerm} --page-size 2 --page 2`);

        expect(first.projects).toHaveLength(2);
        expect(first.paging).toMatchObject({ total: 3, hasNextPage: true });
        expect(second.projects).toHaveLength(1);
        expect(second.paging).toMatchObject({ total: 3, hasNextPage: false });
        const keys = [...first.projects, ...second.projects].map((project) => project.key);
        expect(keys.sort()).toEqual(projectKeys);
      },
      TIMEOUT_MS,
    );
  });
}
