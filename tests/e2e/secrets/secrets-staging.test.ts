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

import { EXIT_CODE_SECRETS_FOUND } from '@/core/config-constants.ts';

import { TestHarness } from '../../integration/harness';
import { COMMERCIAL_RULE_TEST_SECRET, GITHUB_TEST_TOKEN } from '../_common/fake-secrets';
import { STAGING_REGIONS, stagingConfig } from '../_common/staging';

const SCAN_TIMEOUT_MS = 180_000;
const BINARY_DOWNLOADED_MESSAGE = 'sonar-secrets installed at';

for (const region of STAGING_REGIONS) {
  const cfg = stagingConfig(region);

  describe.skipIf(!cfg.hasCredentials)(
    `analyze secrets against SonarQube Cloud staging (${region}) (e2e)`,
    () => {
      let harness: TestHarness;

      beforeEach(async () => {
        harness = await TestHarness.create();
      });

      afterEach(async () => {
        await harness?.dispose();
      });

      it(
        'downloads sonar-secrets and reports the secret of every leaking file',
        async () => {
          harness.cwd.writeFile('file1.ts', `const a = "${GITHUB_TEST_TOKEN}";`);
          harness.cwd.writeFile('file2.ts', `\nconst b = "${GITHUB_TEST_TOKEN}";`);
          harness.cwd.writeFile('clean.ts', 'const x = 1;');

          const result = await harness.run('analyze secrets file1.ts file2.ts clean.ts', {
            extraEnv: cfg.cliEnv,
            timeoutMs: SCAN_TIMEOUT_MS,
          });

          const output = `${result.stdout}\n${result.stderr}`;
          expect(result.exitCode, output).toBe(EXIT_CODE_SECRETS_FOUND);
          expect(result.stderr).toContain(BINARY_DOWNLOADED_MESSAGE);
          expect(output).toMatch(/file1\.ts\s+\[1\] {2}line 1 {2}.*GitHub.* {2}secrets:S\d+/);
          expect(output).toMatch(/file2\.ts\s+\[1\] {2}line 2 {2}.*GitHub.* {2}secrets:S\d+/);
          expect(output).not.toContain('clean.ts');
          expect(output).toContain('2 secrets found');
          expect(output).not.toContain(GITHUB_TEST_TOKEN);
        },
        SCAN_TIMEOUT_MS,
      );

      it(
        'authenticates sonar-secrets and reports the finding of a commercial rule',
        async () => {
          harness.cwd.writeFile(
            'request.http',
            `Authorization: Basic ${COMMERCIAL_RULE_TEST_SECRET}`,
          );

          const result = await harness.run('analyze secrets request.http', {
            extraEnv: cfg.cliEnv,
            timeoutMs: SCAN_TIMEOUT_MS,
          });

          const output = `${result.stdout}\n${result.stderr}`;
          expect(result.exitCode, output).toBe(EXIT_CODE_SECRETS_FOUND);
          expect(output).toMatch(/request\.http\s+\[1\] {2}line 1 {2}.* {2}secrets:S8136/);
          expect(output).toContain('1 secret found');
          expect(output).not.toContain(COMMERCIAL_RULE_TEST_SECRET);
        },
        SCAN_TIMEOUT_MS,
      );

      it(
        'downloads sonar-secrets and reports no secrets for a clean file',
        async () => {
          harness.cwd.writeFile('clean.ts', 'const x = 1;');

          const result = await harness.run('analyze secrets clean.ts', {
            extraEnv: cfg.cliEnv,
            timeoutMs: SCAN_TIMEOUT_MS,
          });

          const output = `${result.stdout}\n${result.stderr}`;
          expect(result.exitCode, output).toBe(0);
          expect(result.stderr).toContain(BINARY_DOWNLOADED_MESSAGE);
          expect(output).toContain('No secrets found');
        },
        SCAN_TIMEOUT_MS,
      );
    },
  );
}
