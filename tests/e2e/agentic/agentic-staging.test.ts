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
import { STAGING_REGIONS, stagingConfig } from '../_common/staging';

const FIXTURE_DIR = join(import.meta.dir, 'fixtures');

const SCAN_TIMEOUT_MS = 180_000;
const HOOK_TIMEOUT_MS = 30_000;

for (const region of STAGING_REGIONS) {
  const cfg = stagingConfig(region);

  describe.skipIf(!cfg.hasCredentials)(
    `analyze agentic against SonarQube Cloud staging (${region}) (e2e)`,
    () => {
      let harness: TestHarness;
      const projectKey = 'techsq-cli-e2e-tests_analyzed';

      beforeEach(async () => {
        harness = await TestHarness.create();
        mkdirSync(harness.cwd.path, { recursive: true });

        cpSync(FIXTURE_DIR, harness.cwd.path, { recursive: true });
      }, HOOK_TIMEOUT_MS);

      afterEach(async () => {
        await harness?.dispose();
      }, HOOK_TIMEOUT_MS);

      it(
        'reports quality issues in json format',
        async () => {
          const result = await harness.run(
            `analyze agentic --file src/sample.py --project ${projectKey} --format json`,
            { extraEnv: cfg.cliEnv, timeoutMs: SCAN_TIMEOUT_MS },
          );

          expect(result.exitCode, result.stderr || result.stdout).toBe(51);
          expect(JSON.parse(result.stdout)).toMatchObject({
            failures: [],
            files: [
              {
                project: projectKey,
                path: 'src/sample.py',
                issues: expect.arrayContaining([
                  expect.objectContaining({
                    rule: 'python:S1763',
                    textRange: expect.objectContaining({ startLine: 4 }),
                  }),
                  expect.objectContaining({
                    rule: 'python:S3516',
                    textRange: expect.objectContaining({ startLine: 7 }),
                  }),
                  expect.objectContaining({
                    rule: 'python:S3923',
                    textRange: expect.objectContaining({ startLine: 8 }),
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
