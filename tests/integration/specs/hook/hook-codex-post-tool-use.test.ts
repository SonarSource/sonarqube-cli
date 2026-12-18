/*
 * SonarQube CLI
 * Copyright (C) 2026 SonarSource Sàrl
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

// Integration tests for `sonar hook codex-post-tool-use`.

import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { A3S_ALLOW_CHANGED_LINES_ANALYSIS_FLAG } from '@/commands/analyze/sqaa-backend.ts';
import { VORTEX_PRODUCT_URL } from '@/core/config-constants.ts';

import { readAnalysisEvents, readCommandEvents } from '../../../_common/telemetry-helpers';
import { TestHarness } from '../../harness';
import { readSqaaAnalyzeRequests, sqaaAnalyzeResponse } from '../../harness/sqaa-analyzer-helpers';
import {
  allSqaaRequestsUseDeep,
  parseSqaaRequestBody,
  sqaaRequestFileCount,
} from '../analyze/sqaa-request-helpers';
import { commitFile, git, initGitRepo } from './git-test-helpers';

const VALID_TOKEN = 'integration-test-token';
const TEST_ORG = 'my-org';
const TEST_ORG_UUID = 'my-org-uuid';
const TEST_PROJECT = 'my-project';

function oneHourAgoIso(): string {
  return new Date(Date.now() - 60 * 60 * 1000).toISOString();
}

function readRecordedNotices(harness: TestHarness): Record<string, string> {
  const state = harness.stateJsonFile.asJson() as {
    config: { otherConnectionNotices: Record<string, string> };
  };
  return state.config.otherConnectionNotices;
}

interface CodexOutput {
  systemMessage?: string;
  hookSpecificOutput: { additionalContext: string };
}

describe('sonar hook codex-post-tool-use', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    commitFile(harness.cwd.path, 'README.md', 'baseline');
    // The hook takes no project option — it always resolves the key through discovery.
    // Committed so it never shows up in the analyzed git change set.
    commitFile(harness.cwd.path, 'sonar-project.properties', `sonar.projectKey=${TEST_PROJECT}\n`);
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'exits 0 and outputs Agentic Analysis JSON when the git change set is clean',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      harness.cwd.writeFile('src/main.ts', 'const x = 1;');

      const result = await harness.run('hook codex-post-tool-use');

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.hookSpecificOutput.hookEventName).toBe('PostToolUse');
      expect(output.hookSpecificOutput.additionalContext).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(parseSqaaRequestBody(sqaaCalls[0].body).analysisDepth).toBeUndefined();
      expect(allSqaaRequestsUseDeep(sqaaCalls)).toBe(false);
    },
    { timeout: 15000 },
  );

  it(
    'delegates the analysis of the change set with the session id when changed-lines filtering is on',
    async () => {
      const issue = {
        rule: 'typescript:S1854',
        message: 'Remove this useless assignment.',
        startLine: 1,
      };
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withFeatureFlags({ [A3S_ALLOW_CHANGED_LINES_ANALYSIS_FLAG]: true })
        .withContextAugmentationBinaryInstalled({
          analyzeStdout: sqaaAnalyzeResponse([{ path: 'src/main.ts', issues: [issue] }]),
        });
      harness.cwd.writeFile('src/main.ts', 'let x = 1;');

      const result = await harness.runWithStdin(
        'hook codex-post-tool-use',
        JSON.stringify({ session_id: 'codex-session' }),
      );

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.hookSpecificOutput.additionalContext).toContain(issue.message);
      expect(readSqaaAnalyzeRequests(harness)).toMatchObject([
        { analysisDepth: 'STANDARD', session: { id: 'codex-session' } },
      ]);
    },
    { timeout: 15000 },
  );

  it(
    'auto-detects the project key from sonar-project.properties',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      harness.cwd.writeFile('src/main.ts', 'const x = 1;');

      const result = await harness.run('hook codex-post-tool-use');

      expect(result.exitCode).toBe(0);
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(parseSqaaRequestBody(sqaaCalls[0].body).projectKey).toBe(TEST_PROJECT);
    },
    { timeout: 15000 },
  );

  it(
    'sends one multi-file STANDARD request when multiple files changed',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      harness.cwd.writeFile('a.ts', 'const a = 1;');
      harness.cwd.writeFile('b.ts', 'const b = 2;');

      const result = await harness.run('hook codex-post-tool-use');

      expect(result.exitCode).toBe(0);
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(sqaaRequestFileCount(sqaaCalls[0].body)).toBe(2);
      expect(allSqaaRequestsUseDeep(sqaaCalls)).toBe(false);
      expect(parseSqaaRequestBody(sqaaCalls[0].body).analysisDepth).toBeUndefined();
    },
    { timeout: 15000 },
  );

  it(
    'lists repository-relative paths when every changed file is outside the project root',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      harness.cwd.writeFile('pkg/sonar-project.properties', 'sonar.projectKey=pkg-project\n');
      harness.cwd.writeFile('pkg/src/.keep', '');
      git(['add', 'pkg'], harness.cwd.path);
      git(['commit', '-m', 'add pkg'], harness.cwd.path);
      harness.cwd.writeFile('other/b.ts', 'export const b = 2;');

      const result = await harness.run('hook codex-post-tool-use', {
        cwd: join(harness.cwd.path, 'pkg/src'),
      });

      expect(result.exitCode).toBe(0);
      const { additionalContext } = JSON.parse(result.stdout.trim()).hookSpecificOutput;
      expect(additionalContext).toContain('other/b.ts (outside-project)');
      expect(additionalContext).not.toContain(harness.cwd.path);
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'exits 0 and warns about entitlement loss when SQAA 403 re-checks to not_entitled',
    async () => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(403)
        .withVortexEntitlement(TEST_ORG, TEST_ORG_UUID, { allowed: false, hasEntitlement: false })
        .start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      harness.cwd.writeFile('src/main.ts', 'const x = 1;');

      const result = await harness.run('hook codex-post-tool-use');

      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      expect(output.hookSpecificOutput.additionalContext).toContain(
        'no longer available on this connection',
      );
      expect(output.hookSpecificOutput.additionalContext).toContain('remove the analysis hooks');
      expect(output.hookSpecificOutput.additionalContext).toContain(VORTEX_PRODUCT_URL);
      expect(
        harness.stateJsonFile.asJson().config.vortexEntitlementLossNotice.lastWarnedAt,
      ).toEqual(expect.any(String));
    },
    { timeout: 15000 },
  );

  it(
    'exits 0 and stays silent on a not_entitled 403 when warned within the last 24h',
    async () => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(403)
        .withVortexEntitlement(TEST_ORG, TEST_ORG_UUID, { allowed: false, hasEntitlement: false })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withVortexEntitlementLossWarnedAt(oneHourAgoIso());
      harness.cwd.writeFile('src/main.ts', 'const x = 1;');

      const result = await harness.run('hook codex-post-tool-use');

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('');
    },
    { timeout: 15000 },
  );

  it(
    'exits 0 and shows the usage-limit message every run on an over_consumption 403',
    async () => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(403)
        .withVortexEntitlement(TEST_ORG, TEST_ORG_UUID, { allowed: false, hasEntitlement: true })
        .start();
      harness.state().withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      harness.cwd.writeFile('src/main.ts', 'const x = 1;');
      const runHook = () => harness.run('hook codex-post-tool-use');

      const firstResult = await runHook();
      const secondResult = await runHook();

      expect(firstResult.exitCode).toBe(0);
      const firstOutput = JSON.parse(firstResult.stdout.trim());
      expect(firstOutput.hookSpecificOutput.additionalContext).toContain('usage limit');
      expect(firstOutput.hookSpecificOutput.additionalContext).not.toContain('sonar integrate');

      expect(secondResult.exitCode).toBe(0);
      const secondOutput = JSON.parse(secondResult.stdout.trim());
      expect(secondOutput.hookSpecificOutput.additionalContext).toContain('usage limit');
      // Unlike the not_entitled case, over_consumption is never throttled via
      // vortexEntitlementLossNotice, so the message keeps showing on every run.
      expect(harness.stateJsonFile.asJson().config.vortexEntitlementLossNotice).toBeUndefined();
    },
    { timeout: 15000 },
  );

  it(
    'exits 0 and outputs no hook response when not authenticated',
    async () => {
      harness.cwd.writeFile('src/main.ts', 'const x = 1;');

      const result = await harness.run('hook codex-post-tool-use');

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('');
    },
    { timeout: 15000 },
  );

  it(
    'exits 0 with empty stdout when the git change set is empty',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);

      const result = await harness.run('hook codex-post-tool-use');

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'resolves and records a non-null project_uuid on CliCommandExecuted',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .withProject(TEST_PROJECT)
        .start();
      // Deliberately do NOT set TELEMETRY_FLUSH_MODE_ENV: it makes commitTelemetryFacts() (which owns
      // CliCommandExecuted) no-op, since it also doubles as the guard that stops the detached
      // flush worker from recursively emitting its own CliCommandExecuted event.
      harness.state().withTelemetryEnabled();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      harness.cwd.writeFile('src/main.ts', 'const x = 1;');

      const result = await harness.run('hook codex-post-tool-use');

      expect(result.exitCode).toBe(0);
      const [analysisEvent] = readAnalysisEvents(harness.sonarUserHome.path);
      expect(analysisEvent.event_payload.analyzer).toBe('sqaa');

      // project_uuid lives only on CliCommandExecuted; the analysis event above is joined to
      // it on the shared invocation_id.
      const [commandEvent] = readCommandEvents(harness.sonarUserHome.path);
      expect(commandEvent.event_payload.command).toBe('hook');
      expect(commandEvent.event_payload.invocation_id).toBe(
        analysisEvent.event_payload.invocation_id,
      );
      expect(commandEvent.event_payload.project_uuid).toBe(`AY${TEST_PROJECT}legacy`);
    },
    { timeout: 15000 },
  );

  it(
    'omits the skip notice when one project is analyzed and another uses a different connection',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      commitFile(
        harness.cwd.path,
        '.sonar-config.json',
        JSON.stringify({
          projects: [
            {
              path: 'app',
              serverUrl: server.baseUrl(),
              organization: TEST_ORG,
              projectKey: TEST_PROJECT,
            },
            {
              path: 'other',
              serverUrl: 'https://sonar.other.example',
              projectKey: 'other-project',
            },
          ],
        }),
      );
      harness.cwd.writeFile('app/main.ts', 'const x = 1;');
      harness.cwd.writeFile('other/main.ts', 'const y = 2;');

      const result = await harness.run('hook codex-post-tool-use');

      const output = JSON.parse(result.stdout) as CodexOutput;
      expect(output.systemMessage).toBeUndefined();
      expect(output.hookSpecificOutput.additionalContext).toContain(
        'other/main.ts (other-connection)',
      );
      expect(
        server
          .getRecordedRequests()
          .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses'),
      ).toHaveLength(1);
    },
    { timeout: 15000 },
  );

  it(
    'says that the project records another server than the active connection',
    async () => {
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      commitFile(
        harness.cwd.path,
        '.sonar-config.json',
        JSON.stringify({
          project: {
            path: '.',
            serverUrl: 'https://sonar.other.example',
            projectKey: TEST_PROJECT,
          },
        }),
      );
      harness.cwd.writeFile('src/main.ts', 'const x = 1;');

      const first = await harness.run('hook codex-post-tool-use');
      harness.state().withOtherConnectionNotices(readRecordedNotices(harness));
      const second = await harness.run('hook codex-post-tool-use');

      const firstOutput = JSON.parse(first.stdout) as CodexOutput;
      const secondOutput = JSON.parse(second.stdout) as CodexOutput;
      expect(firstOutput.systemMessage).toContain(
        'this project uses https://sonar.other.example, but you are connected to',
      );
      expect(firstOutput.hookSpecificOutput.additionalContext).toContain(
        'src/main.ts (other-connection)',
      );
      expect(secondOutput.systemMessage).toBeUndefined();
      expect(secondOutput.hookSpecificOutput.additionalContext).toContain(
        'src/main.ts (other-connection)',
      );
    },
    { timeout: 30000 },
  );
});
