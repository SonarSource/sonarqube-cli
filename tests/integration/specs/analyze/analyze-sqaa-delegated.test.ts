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

// Integration tests for `analyze agentic` when the analyzer process sends the files to Vortex instead of the CLI.

import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  A3S_ALLOW_CHANGED_LINES_ANALYSIS_FLAG,
  A3S_ALLOW_LOCAL_CONTEXT_FLAG,
} from '@/commands/analyze/sqaa-backend.ts';
import { ENV_SKIP_CAG } from '@/commands/integrate/_common/context-augmentation.ts';
import { VORTEX_PRODUCT_URL } from '@/core/config-constants.ts';

import { TestHarness } from '../../harness';
import { readCagInvocations } from '../../harness/cag-helpers';
import { FEATURE_FLAG_ORGANIZATION_UUID } from '../../harness/environment-builder';
import type { FakeSonarQubeServer } from '../../harness/fake-sonarqube-server';
import { readSqaaAnalyzeRequests, sqaaAnalyzeResponse } from '../../harness/sqaa-analyzer-helpers';

const VALID_TOKEN = 'integration-test-token';
const TEST_ORG = 'my-org';
const TEST_PROJECT = 'my-project';
const FILE = 'src/index.ts';
const ISSUE = {
  rule: 'typescript:S1854',
  message: 'Remove this useless assignment.',
  startLine: 1,
};
const TEST_TIMEOUT = { timeout: 15000 };

describe('analyze agentic — delegated analysis backend', () => {
  let harness: TestHarness;
  let server: FakeSonarQubeServer;

  beforeEach(async () => {
    harness = await TestHarness.create();
    server = await harness
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken(VALID_TOKEN)
      .withSqaaResponse({ issues: [ISSUE] })
      .withVortexEntitlement(TEST_ORG, FEATURE_FLAG_ORGANIZATION_UUID, {
        allowed: false,
        hasEntitlement: false,
      })
      .start();
    harness
      .state()
      .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
      .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());
    harness.cwd.writeFile(FILE, 'let x = 1;\n');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  function useDelegatedAnalysis(
    flags: Record<string, boolean>,
    analyzeStdout?: string,
    analyzeExitCode = 0,
  ) {
    harness
      .state()
      .withFeatureFlags(flags)
      .withContextAugmentationBinaryInstalled({ analyzeStdout, analyzeExitCode });
  }

  function hubAnalyses() {
    return server
      .getRecordedRequests()
      .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
  }

  it(
    'analyzes in the CLI and never delegates when both flags are off',
    async () => {
      useDelegatedAnalysis({}, sqaaAnalyzeResponse([{ path: FILE }]));

      const result = await harness.run(`analyze agentic --file ${FILE}`);

      expect(result.stdout).toContain(ISSUE.message);
      expect(hubAnalyses()).toHaveLength(1);
      expect(readSqaaAnalyzeRequests(harness)).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'analyzes in the CLI and never delegates when CAG is turned off, even with both flags on',
    async () => {
      useDelegatedAnalysis(
        { [A3S_ALLOW_CHANGED_LINES_ANALYSIS_FLAG]: true, [A3S_ALLOW_LOCAL_CONTEXT_FLAG]: true },
        sqaaAnalyzeResponse([{ path: FILE }]),
      );

      const result = await harness.run(`analyze agentic --file ${FILE}`, {
        extraEnv: { [ENV_SKIP_CAG]: '1' },
      });

      expect(result.stdout).toContain(ISSUE.message);
      expect(hubAnalyses()).toHaveLength(1);
      expect(readSqaaAnalyzeRequests(harness)).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it.each(['text', 'json'])(
    'reports delegated issues exactly like the CLI analysis reports the same issues (%s)',
    async (format) => {
      const command = `analyze agentic --file ${FILE} --format ${format}`;
      useDelegatedAnalysis({}, sqaaAnalyzeResponse([{ path: FILE, issues: [ISSUE] }]));
      const fromDirect = await harness.run(command);
      useDelegatedAnalysis(
        { [A3S_ALLOW_LOCAL_CONTEXT_FLAG]: true },
        sqaaAnalyzeResponse([{ path: FILE, issues: [ISSUE] }]),
      );

      const fromDelegated = await harness.run(command);

      expect(fromDelegated.stdout).toContain(ISSUE.message);
      expect(fromDelegated.stdout).toBe(fromDirect.stdout);
      expect(fromDelegated.exitCode).toBe(fromDirect.exitCode);
      expect(hubAnalyses()).toHaveLength(1);
      expect(readSqaaAnalyzeRequests(harness)).toHaveLength(1);
    },
    { timeout: 30000 },
  );

  it(
    'hands the request to the analyzer process on stdin and its credentials through the environment',
    async () => {
      useDelegatedAnalysis(
        { [A3S_ALLOW_LOCAL_CONTEXT_FLAG]: true },
        sqaaAnalyzeResponse([{ path: FILE }]),
      );

      const result = await harness.run(`analyze agentic --file ${FILE} --branch feature`);

      expect(result.exitCode).toBe(0);
      expect(readSqaaAnalyzeRequests(harness)).toEqual([
        {
          version: 1,
          projectKey: TEST_PROJECT,
          projectRoot: harness.cwd.path,
          organizationId: FEATURE_FLAG_ORGANIZATION_UUID,
          branchName: 'feature',
          analysisDepth: 'STANDARD',
          syncFileSources: true,
          files: [{ absolutePath: join(harness.cwd.path, FILE), path: FILE }],
        },
      ]);
      const [invocation] = readCagInvocations(harness);
      expect(invocation.argv).toEqual(['a3s', 'analyze']);
      expect(invocation.env).toMatchObject({
        SONAR_CONTEXT_ORGANIZATION: TEST_ORG,
        SONAR_CONTEXT_ORGANIZATION_ID: FEATURE_FLAG_ORGANIZATION_UUID,
        SONAR_CONTEXT_PROJECT: TEST_PROJECT,
        SONAR_CONTEXT_TOKEN: VALID_TOKEN,
        SONAR_CONTEXT_URL: server.baseUrl(),
        SONAR_CONTEXT_WORKSPACE_ROOT: harness.cwd.path,
      });
      expect(hubAnalyses()).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'reports a file the analyzer process failed to analyze as a failure without retrying it in the CLI',
    async () => {
      useDelegatedAnalysis(
        { [A3S_ALLOW_LOCAL_CONTEXT_FLAG]: true },
        sqaaAnalyzeResponse([
          { path: FILE, failure: { code: 'bad_request', message: 'File is too large.' } },
        ]),
      );

      const result = await harness.run(`analyze agentic --file ${FILE}`);

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('File is too large.');
      expect(hubAnalyses()).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it.each([
    { name: 'invalid JSON', stdout: 'not json', exitCode: 0 },
    {
      name: 'another contract version',
      stdout: JSON.stringify({ version: 2, files: [] }),
      exitCode: 0,
    },
    { name: 'no document and a failing exit code', stdout: undefined, exitCode: 3 },
  ])(
    'fails the analysis without calling the Hub when the analyzer process answers with $name',
    async ({ stdout, exitCode }) => {
      useDelegatedAnalysis({ [A3S_ALLOW_LOCAL_CONTEXT_FLAG]: true }, stdout, exitCode);

      const result = await harness.run(`analyze agentic --file ${FILE}`);

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain(
        'The analyzer process gave no usable result.',
      );
      expect(readSqaaAnalyzeRequests(harness)).toHaveLength(1);
      expect(hubAnalyses()).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'reports a forbidden delegated answer with the Vortex unavailable message',
    async () => {
      useDelegatedAnalysis(
        { [A3S_ALLOW_LOCAL_CONTEXT_FLAG]: true },
        sqaaAnalyzeResponse([], { code: 'forbidden', message: 'Forbidden' }),
      );

      const result = await harness.run(`analyze agentic --file ${FILE} --format json`);

      expect(result.exitCode).toBe(1);
      const report = JSON.parse(result.stdout) as {
        globalError?: { kind: string; message: string };
      };
      expect(report.globalError?.kind).toBe('forbidden');
      expect(report.globalError?.message).toContain('not available on this connection');
      expect(report.globalError?.message).toContain(VORTEX_PRODUCT_URL);
      expect(hubAnalyses()).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );
});

describe('analyze agentic — delegation flags on a SonarQube Server connection', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'analyzes in the CLI and never delegates, even with both flags on',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [ISSUE] })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, undefined, server.baseUrl())
        .withFeatureFlags({
          [A3S_ALLOW_CHANGED_LINES_ANALYSIS_FLAG]: true,
          [A3S_ALLOW_LOCAL_CONTEXT_FLAG]: true,
        })
        .withContextAugmentationBinaryInstalled({
          analyzeStdout: sqaaAnalyzeResponse([{ path: FILE }]),
        });
      harness.cwd.writeFile(FILE, 'let x = 1;\n');

      const result = await harness.run(`analyze agentic --file ${FILE}`);

      expect(result.stdout).toContain(ISSUE.message);
      expect(
        server.getRecordedRequests().filter((r) => r.path === '/api/v2/a3s/analyses'),
      ).toHaveLength(1);
      expect(readSqaaAnalyzeRequests(harness)).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );
});
