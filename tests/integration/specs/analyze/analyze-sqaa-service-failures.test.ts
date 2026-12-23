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

// Integration tests for the exit code when the analysis service fails.

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { readAnalysisEvents } from '../../../_common/telemetry-helpers';
import { TestHarness } from '../../harness';
import { commitFile, initGitRepo } from '../hook/git-test-helpers';

const VALID_TOKEN = 'integration-test-token';
const TEST_ORG = 'my-org';
const TEST_PROJECT = 'my-project';

// The secrets scan limit is 60s; 15s aborts these tests under parallel CI load.
const SECRETS_SCAN_TEST_TIMEOUT_MS = 30_000;

describe('analyze — analysis service failures', () => {
  let harness: TestHarness;

  const serviceError = {
    code: 'SERVICE_CALL_ERROR',
    message: 'Error while calling language analysis service',
  };
  const contextError = { code: 'INVALID_CONTEXT', message: 'Analysis quality is low' };
  const parseError = { code: 'PARSE_ERROR', message: 'Error while parsing the file' };
  const unknownError = { code: 'SOMETHING_NEW', message: 'A code this version does not know' };
  const issue = { rule: 'typescript:S1854', message: 'Remove this useless assignment' };
  const notice = 'may not have been fully analyzed';

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  async function arrange(response: {
    issues: (typeof issue)[];
    errors: (typeof serviceError)[];
  }): Promise<void> {
    const server = await harness
      .newFakeServer()
      .withAuthToken(VALID_TOKEN)
      .withSqaaResponse(response)
      .start();
    harness
      .state()
      .withSecretsBinaryInstalled()
      .withTelemetryEnabled()
      .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
      .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());
    harness.cwd.writeFile('a.ts', 'const a = 1;');
  }

  function run(command: string) {
    return harness.run(command, { extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' } });
  }

  const commands = [
    'analyze agentic --file a.ts',
    'analyze agentic',
    'analyze agentic --format json',
    'analyze',
    'analyze --format json',
  ];

  for (const command of commands) {
    it(
      `exits 1 when the service fails and there are no issues: ${command}`,
      async () => {
        await arrange({ issues: [], errors: [serviceError] });

        const result = await run(command);

        expect(result.exitCode).toBe(1);
        expect(result.stdout + result.stderr).toContain('SERVICE_CALL_ERROR');
        if (command.endsWith('json')) {
          expect(result.stdout).not.toContain(notice);
          const report = JSON.parse(result.stdout) as {
            summary?: { totalErrors: number };
            agentic?: { summary: { totalErrors: number } };
          };
          expect((report.agentic ?? report).summary?.totalErrors).toBe(1);
        } else {
          expect(result.stdout + result.stderr).toContain(notice);
        }
        const event = readAnalysisEvents(harness.sonarUserHome.path).find(
          (candidate) => candidate.event_payload.analyzer === 'sqaa',
        );
        expect(event?.event_payload.exit_code).toBe(1);
        expect(event?.event_payload.details).toBe(
          JSON.stringify({ counts_by_error_code: { SERVICE_CALL_ERROR: 1 } }),
        );
      },
      { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
    );

    it(
      `exits 51 when the service fails and there are issues: ${command}`,
      async () => {
        await arrange({ issues: [issue], errors: [serviceError] });

        const result = await run(command);

        expect(result.exitCode).toBe(51);
        if (!command.endsWith('json')) {
          expect(result.stdout + result.stderr).toContain(notice);
        }
        const event = readAnalysisEvents(harness.sonarUserHome.path).find(
          (candidate) => candidate.event_payload.analyzer === 'sqaa',
        );
        expect(JSON.parse(event?.event_payload.details ?? '{}')).toEqual({
          rule_keys: [issue.rule],
          counts_by_rule: { [issue.rule]: 1 },
          counts_by_error_code: { SERVICE_CALL_ERROR: 1 },
        });
      },
      { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
    );
  }

  for (const error of [contextError, parseError, unknownError]) {
    it(
      `keeps exit 0 when the only error is ${error.code}`,
      async () => {
        await arrange({ issues: [], errors: [error] });

        const result = await run('analyze agentic --file a.ts');

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).not.toContain(notice);
      },
      { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
    );
  }
});
