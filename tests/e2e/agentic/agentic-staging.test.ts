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

import { cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../integration/harness';
import {
  createProject,
  deleteProject,
  STAGING_REGIONS,
  stagingConfig,
  uniqueProjectKey,
} from '../_common/staging';

const FIXTURE_DIR = join(import.meta.dir, 'fixtures');

const SCAN_TIMEOUT_MS = 180_000;
const HOOK_TIMEOUT_MS = 30_000;

for (const region of STAGING_REGIONS) {
  const cfg = stagingConfig(region);

  describe.skipIf(!cfg.hasCredentials)(
    `analyze agentic against SonarQube Cloud staging (${region}) (e2e)`,
    () => {
      let harness: TestHarness;
      let projectKey: string;

      beforeEach(async () => {
        harness = await TestHarness.create();
        mkdirSync(harness.cwd.path, { recursive: true });

        cpSync(FIXTURE_DIR, harness.cwd.path, { recursive: true });

        projectKey = uniqueProjectKey('sonarqube-cli-its-agentic');
        await createProject(cfg, projectKey);
      }, HOOK_TIMEOUT_MS);

      afterEach(async () => {
        if (projectKey) {
          await deleteProject(cfg, projectKey).catch((err) => {
            console.warn(`[agentic-staging] teardown failed for project ${projectKey}: ${err}`);
          });
        }
        await harness?.dispose();
      }, HOOK_TIMEOUT_MS);

      it(
        'reports quality issues in json format',
        async () => {
          const result = await harness.run(
            `analyze agentic --file sample.py --project ${projectKey} --format json`,
            { extraEnv: cfg.cliEnv, timeoutMs: SCAN_TIMEOUT_MS },
          );

          expect(result.exitCode, result.stderr || result.stdout).toBe(51);
          // A fresh project can report INVALID_CONTEXT until its first CI analysis.
          expect(JSON.parse(result.stdout)).toMatchObject({
            failures: [],
            files: [
              {
                project: projectKey,
                path: 'sample.py',
                issues: expect.arrayContaining([
                  expect.objectContaining({
                    rule: 'python:S1763',
                    textRange: expect.objectContaining({ startLine: 3 }),
                  }),
                  expect.objectContaining({
                    rule: 'python:S3516',
                    textRange: expect.objectContaining({ startLine: 6 }),
                  }),
                  expect.objectContaining({
                    rule: 'python:S3923',
                    textRange: expect.objectContaining({ startLine: 7 }),
                  }),
                ]),
              },
            ],
          });
        },
        SCAN_TIMEOUT_MS,
      );
    },
  );
}
