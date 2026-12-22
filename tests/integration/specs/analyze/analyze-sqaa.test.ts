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

// Integration tests for `analyze agentic` and `verify` commands.

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  SQAA_ANALYZE_AGENTIC_CALLER_COMMAND,
  SQAA_ANALYZE_CALLER_COMMAND,
} from '@/commands/analyze/sqaa-analysis-telemetry.ts';
import { CLAUDE_VORTEX_FEATURE_ID } from '@/commands/integrate/_common/vortex.ts';
import { SECRETS_CALLER_COMMANDS, VORTEX_PRODUCT_URL } from '@/core/config-constants.ts';

import {
  expectAgentPromptHint,
  expectNoAgentPromptHint,
} from '../../../_common/agent-hint-assertions.js';
import { readStatsEvents, readStatsRuleDescriptions } from '../../../_common/stats-helpers.ts';
import type { StoredAnalysisCompletedEvent } from '../../../_common/telemetry-helpers';
import {
  readAnalysisEvents,
  readCommandEvents,
  readTargetProjectResolvedEvents,
} from '../../../_common/telemetry-helpers';
import { type CliResult, TestHarness } from '../../harness';
import type { SqaaIssueConfig } from '../../harness/fake-sonarqube-server';
import { commitFile, git, initGitRepo, stageFile } from '../hook/git-test-helpers';
import {
  allSqaaRequestsUseDeep,
  parseSqaaRequestBody,
  sqaaRequestFileCount,
  sqaaRequestFirstFilePath,
  totalSqaaFilesSent,
} from './sqaa-request-helpers';

const VALID_TOKEN = 'integration-test-token';
const TEST_ORG = 'my-org';
const TEST_ORG_UUID = 'my-org-uuid';
const TEST_PROJECT = 'my-project';
// sonar-ignore-next-line
const GITHUB_TEST_TOKEN = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef1234';
const EXIT_CODE_SECRETS_FOUND = 51;
const HTTP_TOO_MANY_REQUESTS = 429;

// The secrets scan limit is 60s; 15s aborts these tests under parallel CI load.
const SECRETS_SCAN_TEST_TIMEOUT_MS = 30_000;

describe('analyze (no subcommand)', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'exits with code 1 and prompts to authenticate when no active connection',
    async () => {
      const result = await harness.run('analyze');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('❌ Not authenticated.');
      expect(output).toContain("  → Run 'sonar auth login' to authenticate.");
    },
    { timeout: 15000 },
  );

  it(
    'runs secrets scan then agentic analysis on the change set',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('new.ts', 'const x = 1;');

      const result = await harness.run('analyze', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No secrets found');
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(sqaaCalls[0].headers['x-sonar-invocation-id']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'outputs combined JSON report with secrets and agentic results',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('new.ts', 'const x = 1;');

      const result = await harness.run('analyze --format json', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as {
        secrets: { issues: unknown[]; summary: { totalIssues: number } };
        agentic: { summary: { totalIssues: number } } | null;
      };
      expect(report.secrets.issues).toHaveLength(0);
      expect(report.secrets.summary.totalIssues).toBe(0);
      expect(report.agentic).not.toBeNull();
      expect(report.agentic?.summary.totalIssues).toBe(0);
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'outputs combined JSON report with agentic null when secrets finds a secret',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('leaked.ts', `const token = "${GITHUB_TEST_TOKEN}";`);

      const result = await harness.run('analyze --format json', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      const report = JSON.parse(result.stdout) as {
        secrets: { issues: unknown[]; summary: { totalIssues: number } };
        agentic: null;
      };
      expect(report.secrets.summary.totalIssues).toBeGreaterThan(0);
      expect(report.agentic).toBeNull();
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'outputs combined JSON report for a single file in JSON mode (--file --format json)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('target.ts', 'const x = 1;');

      const result = await harness.run('analyze --file target.ts --format json', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as {
        secrets: { issues: unknown[]; summary: { totalIssues: number } };
        agentic: { summary: { totalIssues: number } } | null;
      };
      expect(report.secrets.issues).toHaveLength(0);
      expect(report.secrets.summary.totalIssues).toBe(0);
      expect(report.agentic).not.toBeNull();
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'exits with code 51 and skips agentic when secrets finds a secret (text mode)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('leaked.ts', `const token = "${GITHUB_TEST_TOKEN}";`);

      const result = await harness.run('analyze', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      // Fail-fast: agentic analysis must not be called when secrets are found.
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'runs secrets and agentic on a single file in text mode (--file)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('target.ts', 'const x = 1;');

      const result = await harness.run('analyze --file target.ts', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(0);
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'does not print help when --file is used without a configured project',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);

      harness.cwd.writeFile('target.ts', 'const x = 1;');

      const result = await harness.run('analyze --file target.ts', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      const output = result.stdout + result.stderr;
      expect(result.exitCode).toBe(0);
      expect(output).toContain('No secrets found');
      expect(output).toContain('Vortex analysis skipped: no project configured');
      expect(output).not.toContain('Usage: sonar analyze');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'uses an explicit --project for the bare analyze command in change-set mode',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('new.ts', 'const x = 1;');

      const result = await harness.run('analyze --project explicit-project', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(0);
      const output = result.stdout + result.stderr;
      expect(output).not.toContain('no project configured');
      expect(output).toContain('No secrets found');
      expect(output).toContain('No issues found');

      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      const request = parseSqaaRequestBody(sqaaCalls[0].body);
      expect(sqaaRequestFirstFilePath(sqaaCalls[0].body)).toBe('new.ts');
      expect(request.projectKey).toBe('explicit-project');
      expect(request.files).toHaveLength(1);
      expect(request.analysisDepth).toBe('DEEP');
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'uses an explicit --project for the bare analyze command in JSON mode',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('new.ts', 'const x = 1;');

      const result = await harness.run('analyze --project explicit-project --format json', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as {
        agentic: { summary: { totalIssues: number } } | null;
        secrets: { issues: unknown[]; summary: { totalIssues: number } };
      };
      expect(report.secrets.issues).toHaveLength(0);
      expect(report.agentic).not.toBeNull();
      expect(report.agentic?.summary.totalIssues).toBe(0);

      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      const request = JSON.parse(sqaaCalls[0].body ?? '{}') as { projectKey?: string };
      expect(request.projectKey).toBe('explicit-project');
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'exits with code 0 and reports no files when change set is empty (text mode)',
    async () => {
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      const result = await harness.run('analyze', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('no files in the change set');
    },
    { timeout: 15000 },
  );

  it(
    'outputs combined JSON report with empty results when change set is empty',
    async () => {
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      const result = await harness.run('analyze --format json', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as {
        secrets: { issues: unknown[]; summary: { totalIssues: number } };
        agentic: { files: unknown[]; summary: { totalIssues: number } } | null;
      };
      expect(report.secrets.issues).toHaveLength(0);
      expect(report.agentic).not.toBeNull();
      expect(report.agentic?.files).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'JSON report includes ignored files when all change-set files are excluded (--format json)',
    async () => {
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      // Binary file only — NUL byte triggers binary detection, excluded from change set.
      writeFileSync(join(harness.cwd.path, 'image.bin'), Buffer.alloc(1));

      const result = await harness.run('analyze --format json', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as {
        secrets: { issues: unknown[] };
        agentic: { ignored: { path: string; reason: string }[] } | null;
      };
      expect(report.secrets.issues).toHaveLength(0);
      expect(report.agentic).not.toBeNull();
      expect(report.agentic?.ignored.length).toBeGreaterThan(0);
      expect(report.agentic?.ignored[0].reason).toBe('binary');
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'outputs combined JSON report with secrets null when secrets binary is not installed',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('new.ts', 'const x = 1;');

      const result = await harness.run('analyze --format json');

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as {
        secrets: null;
        agentic: { summary: { totalIssues: number } } | null;
      };
      expect(report.secrets).toBeNull();
      expect(report.agentic).not.toBeNull();
      expect(report.agentic?.summary.totalIssues).toBe(0);
    },
    { timeout: 15000 },
  );

  it(
    'outputs combined JSON report with agentic results for an on-premise connection',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, undefined, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('new.ts', 'const x = 1;');

      const result = await harness.run('analyze --format json', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as {
        secrets: { issues: unknown[]; summary: { totalIssues: number } };
        agentic: { summary: { totalIssues: number } } | null;
      };
      expect(report.secrets.issues).toHaveLength(0);
      expect(report.agentic).not.toBeNull();
      expect(report.agentic?.summary.totalIssues).toBe(0);
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );
});

describe('analyze agentic', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'exits with code 2 when file does not exist',
    async () => {
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);

      const result = await harness.run('analyze agentic --file nonexistent.ts');

      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).toContain('File not found');
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 1 and prompts to authenticate when no active connection',
    async () => {
      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('❌ Not authenticated.');
      expect(output).toContain("  → Run 'sonar auth login' to authenticate.");
    },
    { timeout: 15000 },
  );

  it(
    'calls SQAA on SonarQube Server via /api/v2/a3s/analyses',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN);

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run(
        `analyze agentic --file src/index.ts --project ${TEST_PROJECT}`,
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 1 when no extension registered for this project',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      // Connection exists but no withSqaaFeature() → no projectKey in state → error
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain(
        'Vortex analysis requires a project, but none is configured for this directory.',
      );
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'calls SQAA API when --project and --branch are provided (bypasses extension registry)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      // Cloud auth only — no extension registered; --project + --branch bypass registry lookup
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run(
        `analyze agentic --file src/index.ts --project ${TEST_PROJECT} --branch main`,
      );

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 1 and names the file in the remediation hint when the --file path cannot be read as a file',
    async () => {
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);

      harness.cwd.writeFile('src/.keep', '');

      const result = await harness.run(`analyze agentic --file src --project ${TEST_PROJECT}`);

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('Failed to read file');
      expect(output).toContain(
        "  → Check that 'src' exists and is readable as a file, then retry.",
      );
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'calls SQAA API and reports No issues found for clean file',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(result.stdout + result.stderr).toContain('STANDARD analysis');
      expect(parseSqaaRequestBody(sqaaCalls[0].body).analysisDepth).toBeUndefined();
    },
    { timeout: 15000 },
  );

  it(
    'resolves the project key from a recorded Vortex feature',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl(), {
          featureId: CLAUDE_VORTEX_FEATURE_ID,
        });

      harness.cwd.writeFile('index.ts', 'const x = 1;');
      const result = await harness.run('analyze agentic --file index.ts');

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
    'resolves the project key from a linked git worktree using the main checkout registry entry',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      // Record the SQAA feature against the main checkout, as `sonar integrate` would.
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      // Make the main checkout a git repo and add a linked worktree beside it.
      initGitRepo(harness.cwd.path);
      commitFile(harness.cwd.path, 'README.md', '# test\n');
      const worktreePath = join(dirname(harness.cwd.path), 'linked-worktree');
      git(['worktree', 'add', worktreePath, '-b', 'feature/x'], harness.cwd.path);
      writeFileSync(join(worktreePath, 'index.ts'), 'const x = 1;');

      // Run from the worktree, whose repo root never matches the registered projectRoot.
      const result = await harness.run('analyze agentic --file index.ts', { cwd: worktreePath });

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(parseSqaaRequestBody(sqaaCalls[0].body).projectKey).toBe(TEST_PROJECT);
    },
    { timeout: 15000 },
  );

  it(
    'resolves the project key from the main checkout when SQAA was integrated in a linked worktree',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      initGitRepo(harness.cwd.path);
      commitFile(harness.cwd.path, 'README.md', '# test\n');
      const worktreePath = join(dirname(harness.cwd.path), 'linked-worktree');
      git(['worktree', 'add', worktreePath, '-b', 'feature/y'], harness.cwd.path);

      // Record SQAA as if integrate ran inside the linked worktree.
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl(), {
          targetRoot: worktreePath,
          repoRoot: harness.cwd.path,
        });

      writeFileSync(join(harness.cwd.path, 'index.ts'), 'const x = 1;');
      const result = await harness.run('analyze agentic --file index.ts');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(parseSqaaRequestBody(sqaaCalls[0].body).projectKey).toBe(TEST_PROJECT);
    },
    { timeout: 15000 },
  );

  it(
    'prefers the current worktree SQAA feature when multiple worktrees registered different project keys',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      initGitRepo(harness.cwd.path);
      commitFile(harness.cwd.path, 'README.md', '# test\n');
      const worktreePath = join(dirname(harness.cwd.path), 'linked-worktree');
      git(['worktree', 'add', worktreePath, '-b', 'feature/z'], harness.cwd.path);

      const linkedProject = 'linked-worktree-project';
      const mainProject = 'main-checkout-project';
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, mainProject, TEST_ORG, server.baseUrl(), {
          targetRoot: harness.cwd.path,
          repoRoot: harness.cwd.path,
        })
        .withSqaaFeature(harness.cwd.path, linkedProject, TEST_ORG, server.baseUrl(), {
          targetRoot: worktreePath,
          repoRoot: harness.cwd.path,
        });

      writeFileSync(join(worktreePath, 'index.ts'), 'const x = 1;');
      const result = await harness.run('analyze agentic --file index.ts', { cwd: worktreePath });

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(parseSqaaRequestBody(sqaaCalls[0].body).projectKey).toBe(linkedProject);
    },
    { timeout: 15000 },
  );

  it(
    'sends one multi-file DEEP request when multiple --file paths are given',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('a.ts', 'const a = 1;');
      harness.cwd.writeFile('b.ts', 'const b = 2;');

      const result = await harness.run(
        `analyze agentic --project ${TEST_PROJECT} --file a.ts --file b.ts`,
      );

      expect(result.exitCode).toBe(0);
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(sqaaRequestFileCount(sqaaCalls[0].body)).toBe(2);
      expect(allSqaaRequestsUseDeep(sqaaCalls)).toBe(true);
      expect(parseSqaaRequestBody(sqaaCalls[0].body).analysisDepth).toBe('DEEP');
      expect(result.stdout + result.stderr).toContain('DEEP analysis');
    },
    { timeout: 15000 },
  );

  it(
    'uses STANDARD depth when change-set is run with --depth STANDARD',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      initGitRepo(harness.cwd.path);
      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('new.ts', 'const x = 1;');

      const result = await harness.run(
        `analyze agentic --project ${TEST_PROJECT} --depth STANDARD`,
      );

      expect(result.exitCode).toBe(0);
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(parseSqaaRequestBody(sqaaCalls[0].body).analysisDepth).toBeUndefined();
      expect(result.stdout + result.stderr).toContain('STANDARD analysis');
    },
    { timeout: 15000 },
  );

  it(
    'uses STANDARD depth for multi --file when --depth STANDARD is set',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('a.ts', 'const a = 1;');
      harness.cwd.writeFile('b.ts', 'const b = 2;');

      const result = await harness.run(
        `analyze agentic --project ${TEST_PROJECT} --file a.ts --file b.ts --depth STANDARD`,
      );

      expect(result.exitCode).toBe(0);
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(parseSqaaRequestBody(sqaaCalls[0].body).analysisDepth).toBeUndefined();
      expect(result.stdout + result.stderr).toContain('STANDARD analysis');
    },
    { timeout: 15000 },
  );

  it(
    'uses DEEP depth for single --file when --depth DEEP is set',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run(
        `analyze agentic --project ${TEST_PROJECT} --file src/index.ts --depth DEEP`,
      );

      expect(result.exitCode).toBe(0);
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(parseSqaaRequestBody(sqaaCalls[0].body).analysisDepth).toBe('DEEP');
      expect(result.stdout + result.stderr).toContain('DEEP analysis');
    },
    { timeout: 15000 },
  );

  it(
    'includes analysisDepth in JSON report output',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run(
        `analyze agentic --project ${TEST_PROJECT} --file src/index.ts --format json`,
      );

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as { analysisDepth: string };
      expect(report.analysisDepth).toBe('STANDARD');
    },
    { timeout: 15000 },
  );

  it(
    'rejects invalid --depth values',
    async () => {
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      const result = await harness.run(`analyze agentic --project ${TEST_PROJECT} --depth QUICK`);

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('Allowed choices are STANDARD, DEEP');
    },
    { timeout: 15000 },
  );

  it(
    'calls SQAA API and displays found issues with line numbers',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({
          issues: [
            { rule: 'python:S1234', message: 'Refactor this method', startLine: 5 },
            { rule: 'python:S5678', message: 'Remove this unused variable' },
          ],
        })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('main.py', 'def foo():\n  pass\n');

      const result = await harness.run('analyze agentic --file main.py');

      expect(result.exitCode).toBe(51);
      const output = result.stdout + result.stderr;
      expect(output).toContain('2 issues');
      expect(output).toContain('Refactor this method');
      expect(output).toContain('line 5');
      expect(output).toContain('python:S1234');
    },
    { timeout: 15000 },
  );

  it(
    'calls SQAA API and displays API-level errors',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({
          issues: [],
          errors: [{ code: 'NOT_ENTITLED', message: 'Organization is not entitled to SQAA' }],
        })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(0);
      const output = result.stdout + result.stderr;
      expect(output).toContain('NOT_ENTITLED');
      expect(output).toContain('not entitled');
      expect(output).not.toContain('No issues found');
    },
    { timeout: 15000 },
  );
});

describe('analyze — analysis service failures', () => {
  let harness: TestHarness;

  const serviceError = {
    code: 'SERVICE_CALL_ERROR',
    message: 'Error while calling language analysis service',
  };
  const contextError = { code: 'INVALID_CONTEXT', message: 'Analysis quality is low' };
  const parseError = { code: 'PARSE_ERROR', message: 'Error while parsing the file' };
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
          expect(result.stdout).toContain('"totalErrors": 1');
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

  for (const error of [contextError, parseError]) {
    it(
      `keeps exit 0 when the only error is ${error.code}`,
      async () => {
        await arrange({ issues: [], errors: [error] });

        const result = await run('analyze agentic --file a.ts');

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).not.toContain(notice);
      },
      { timeout: 15000 },
    );
  }
});

describe('analyze agentic — analysis telemetry', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'writes CliAnalysisCompleted to telemetry-events.ndjson on a clean run',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withTelemetryEnabled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(0);
      const events = readAnalysisEvents(harness.sonarUserHome.path);
      expect(events).toHaveLength(1);
      expect(events[0].metadata.event_type).toBe('Analytics.Cli.CliAnalysisCompleted');
      const completed = events[0];
      expect(completed.event_payload.caller_command).toBe(SQAA_ANALYZE_AGENTIC_CALLER_COMMAND);
      expect(completed.event_payload.analyzer).toBe('sqaa');
      expect(completed.event_payload.findings_count).toBe(0);
      expect(completed.event_payload.exit_code).toBe(0);
      expect(completed.event_payload.errors_count).toBe(0);
      expect(completed.event_payload.failures_count).toBe(0);
      expect(completed.event_payload.scan_duration_ms).toBeGreaterThanOrEqual(0);
      expect(completed.event_payload.analysis_id).toMatch(/^[0-9a-f-]{36}$/);
    },
    { timeout: 15000 },
  );

  it(
    'records agent_session_id from CLAUDE_CODE_SESSION_ID on CliAnalysisCompleted',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withTelemetryEnabled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts', {
        extraEnv: { CLAUDE_CODE_SESSION_ID: 'claude-analyze-session' },
      });

      expect(result.exitCode).toBe(0);
      const [completed] = readAnalysisEvents(harness.sonarUserHome.path);
      expect(completed.event_payload.agent_session_id).toBe('claude-analyze-session');
    },
    { timeout: 15000 },
  );

  it(
    'writes a single CliAnalysisCompleted with populated details when issues are found',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({
          issues: [
            { rule: 'typescript:S1234', message: 'Fix this', startLine: 1 },
            { rule: 'typescript:S1234', message: 'Fix that', startLine: 2 },
          ],
        })
        .start();

      harness
        .state()
        .withTelemetryEnabled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;\nconst y = 2;\n');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      const events = readAnalysisEvents(harness.sonarUserHome.path);
      expect(events).toHaveLength(1);
      const [completed] = events;
      expect(completed.event_payload.findings_count).toBe(2);
      expect(completed.event_payload.exit_code).toBe(EXIT_CODE_SECRETS_FOUND);
      expect(JSON.parse(completed.event_payload.details)).toEqual({
        rule_keys: ['typescript:S1234'],
        counts_by_rule: { 'typescript:S1234': 2 },
      });
    },
    { timeout: 15000 },
  );

  it(
    'records exactly one stats event and upserts rule messages when issues are found',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({
          issues: [
            { rule: 'typescript:S1234', message: 'Fix this', startLine: 1 },
            { rule: 'typescript:S1234', message: 'Fix that', startLine: 2 },
          ],
        })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;\nconst y = 2;\n');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      const events = readStatsEvents(harness.sonarUserHome.path);
      expect(events).toHaveLength(1);
      const [event] = events;
      expect(event.caller_command).toBe(SQAA_ANALYZE_AGENTIC_CALLER_COMMAND);
      expect(event.run_trigger).toBe('manual');
      expect(event.parsedDetails.analyzer).toBe('sqaa');
      expect(event.parsedDetails.findingsCount).toBe(2);
      expect(event.parsedDetails.ruleCounts).toEqual({ 'typescript:S1234': 2 });

      const ruleDescriptions = readStatsRuleDescriptions(harness.sonarUserHome.path);
      expect(ruleDescriptions).toHaveLength(1);
      expect(ruleDescriptions[0].rule_key).toBe('typescript:S1234');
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

      // Deliberately do NOT set TELEMETRY_FLUSH_MODE_ENV: it makes commitTelemetryFacts()
      // no-op, since it also doubles as the guard that stops the detached flush worker
      // from recursively emitting its own events.
      harness
        .state()
        .withTelemetryEnabled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(0);
      const [analysisEvent] = readAnalysisEvents(harness.sonarUserHome.path);
      expect(analysisEvent.event_payload.analyzer).toBe('sqaa');

      // project_uuid lives only on CliCommandExecuted; the analysis event above is joined to
      // it on the shared invocation_id.
      const [commandEvent] = readCommandEvents(harness.sonarUserHome.path);
      expect(commandEvent.event_payload.command).toBe('analyze');
      expect(commandEvent.event_payload.invocation_id).toBe(
        analysisEvent.event_payload.invocation_id,
      );
      expect(commandEvent.event_payload.project_uuid).toBe(`AY${TEST_PROJECT}legacy`);
      expect(commandEvent.event_payload.target_project_count).toBe(1);
      expect(commandEvent.event_payload.connection_type).not.toBeNull();
      const targetProjects = readTargetProjectResolvedEvents(harness.sonarUserHome.path);
      expect(
        targetProjects.map((targetProject) => targetProject.event_payload.project_uuid),
      ).toEqual([`AY${TEST_PROJECT}legacy`]);
      expect(targetProjects[0].event_payload.invocation_id).toBe(
        commandEvent.event_payload.invocation_id,
      );
    },
    { timeout: 15000 },
  );
});

describe('sonar analyze — analysis telemetry', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  function readCompletedEventsForAnalyzer(
    analyzer: 'sqaa' | 'sonar-secrets',
  ): StoredAnalysisCompletedEvent[] {
    return readAnalysisEvents(harness.sonarUserHome.path).filter(
      (event) => event.event_payload.analyzer === analyzer,
    );
  }

  it(
    'writes separate CliAnalysisCompleted events for secrets and sqaa on bare analyze --file (text)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withTelemetryEnabled()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze --file src/index.ts');

      expect(result.exitCode).toBe(0);
      const secretsEvents = readCompletedEventsForAnalyzer('sonar-secrets');
      const sqaaEvents = readCompletedEventsForAnalyzer('sqaa');
      expect(secretsEvents).toHaveLength(1);
      expect(sqaaEvents).toHaveLength(1);
      expect(secretsEvents[0].event_payload.caller_command).toBe(SECRETS_CALLER_COMMANDS.analyze);
      expect(sqaaEvents[0].event_payload.caller_command).toBe(SQAA_ANALYZE_CALLER_COMMAND);
      expect(secretsEvents[0].event_payload.findings_count).toBe(0);
      expect(sqaaEvents[0].event_payload.findings_count).toBe(0);
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'writes CliAnalysisCompleted with caller_command analyze on bare analyze --format json --file',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withTelemetryEnabled()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze --format json --file src/index.ts');

      expect(result.exitCode).toBe(0);
      const secretsEvents = readCompletedEventsForAnalyzer('sonar-secrets');
      const sqaaEvents = readCompletedEventsForAnalyzer('sqaa');
      expect(secretsEvents).toHaveLength(1);
      expect(sqaaEvents).toHaveLength(1);
      expect(secretsEvents[0].event_payload.caller_command).toBe(SECRETS_CALLER_COMMANDS.analyze);
      expect(sqaaEvents[0].event_payload.caller_command).toBe(SQAA_ANALYZE_CALLER_COMMAND);
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'records a non-null project_uuid on CliCommandExecuted for bare analyze --file (text)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .withProject(TEST_PROJECT)
        .start();

      // Do NOT enable flush mode: TELEMETRY_FLUSH_MODE_ENV no-ops commitTelemetryFacts(),
      // so neither analysis events nor CliCommandExecuted would be written.
      harness
        .state()
        .withTelemetryEnabled()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze --file src/index.ts');

      expect(result.exitCode).toBe(0);
      const [analysisEvent] = readCompletedEventsForAnalyzer('sqaa');

      const [commandEvent] = readCommandEvents(harness.sonarUserHome.path);
      expect(commandEvent.event_payload.invocation_id).toBe(
        analysisEvent.event_payload.invocation_id,
      );
      expect(commandEvent.event_payload.command).toBe('analyze');
      expect(commandEvent.event_payload.project_uuid).toBe(`AY${TEST_PROJECT}legacy`);
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'records a non-null project_uuid on CliCommandExecuted for bare analyze --format json --file',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .withProject(TEST_PROJECT)
        .start();

      harness
        .state()
        .withTelemetryEnabled()
        .withSecretsBinaryInstalled()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze --format json --file src/index.ts');

      expect(result.exitCode).toBe(0);
      const [commandEvent] = readCommandEvents(harness.sonarUserHome.path);
      expect(commandEvent.event_payload.command).toBe('analyze');
      expect(commandEvent.event_payload.project_uuid).toBe(`AY${TEST_PROJECT}legacy`);
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );
});

describe('analyze agentic — change-set mode (no --file)', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    // All change-set tests need a real git repo in cwd.
    initGitRepo(harness.cwd.path);
    // Ignore harness-internal files the CLI binary may create in cwd (e.g. .claude/).
    commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'exits with code 0 and reports no files when change set is empty',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      // Empty repo: first commit with no changes after it.
      commitFile(harness.cwd.path, 'README.md', 'hello');

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('no files in the change set');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'default mode: analyzes unstaged modified files vs HEAD',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'app.ts', 'const a = 1;');
      // Modify without staging — should appear in `git diff HEAD`
      harness.cwd.writeFile('app.ts', 'const a = 2;');

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
    },
    { timeout: 15000 },
  );

  it(
    'default mode: includes untracked non-ignored files',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      // New untracked file — not in any commit, not ignored
      harness.cwd.writeFile('new-feature.ts', 'export const x = 1;');

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
    },
    { timeout: 15000 },
  );

  it(
    'default mode: excludes git-ignored files',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      // Append dist/ to the existing .gitignore (already committed in beforeEach)
      commitFile(harness.cwd.path, '.gitignore', '.claude/\ndist/\n');
      harness.cwd.writeFile('dist/bundle.js', 'console.log("built");');

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(0);
      // No files to analyze (ignored file excluded, nothing else changed)
      expect(result.stdout + result.stderr).toContain('no files in the change set');
    },
    { timeout: 15000 },
  );

  it(
    'bare analyze exits with code 2 when --staged and --base are combined, before any scan',
    async () => {
      const binaries = await harness.newFakeBinariesServer().start();
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('app.ts', 'const a = 1;');

      const result = await harness.run('analyze --staged --base main');

      expect(binaries.getRecordedRequests()).toHaveLength(0);
      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).toContain(
        '--staged and --base cannot be used together',
      );
      expect(
        server.getRecordedRequests().filter((r) => /secrets|a3s|analysis|analyses/.test(r.path)),
      ).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'bare analyze --format json exits with code 2 when --staged and --base are combined',
    async () => {
      const binaries = await harness.newFakeBinariesServer().start();
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('app.ts', 'const a = 1;');

      const result = await harness.run('analyze --staged --base main --format json');

      expect(binaries.getRecordedRequests()).toHaveLength(0);
      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).toContain(
        '--staged and --base cannot be used together',
      );
      expect(
        server.getRecordedRequests().filter((r) => /secrets|a3s|analysis|analyses/.test(r.path)),
      ).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 2 when --staged and --base are combined',
    async () => {
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);

      commitFile(harness.cwd.path, 'README.md', 'hello');

      const result = await harness.run('analyze agentic --staged --base main');

      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).toContain(
        '--staged and --base cannot be used together',
      );
    },
    { timeout: 15000 },
  );

  it(
    'warns but auto-proceeds in non-TTY when change set exceeds the large-set threshold',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      for (let i = 1; i <= 51; i++) {
        harness.cwd.writeFile(`file${i}.ts`, `const x${i} = ${i};`);
      }

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('large number of files (51)');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(sqaaRequestFileCount(sqaaCalls[0].body)).toBe(51);
      expect(allSqaaRequestsUseDeep(sqaaCalls)).toBe(true);
    },
    { timeout: 30000 },
  );

  it.each([false, true])(
    'does not analyze when a large run is declined (explicit files: %s)',
    async (explicit) => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());
      const files = Array.from({ length: 51 }, (_, i) => `file${i}.ts`);
      for (const file of files) harness.cwd.writeFile(file, 'export const x = 1;');
      const args = explicit ? files.map((file) => `--file ${file}`).join(' ') : '';
      const session = harness.runInteractive(`analyze agentic ${args}`, {
        extraEnv: { SONARQUBE_CLI_MOCK_TTY: '1' },
      });
      await session.decline('Do you wish to proceed?');
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(server.getRecordedRequests().filter((r) => r.path.endsWith('/analyses'))).toHaveLength(
        0,
      );
    },
    { timeout: 15000 },
  );

  it(
    'skips the large change set warning with --force',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      for (let i = 1; i <= 51; i++) {
        harness.cwd.writeFile(`file${i}.ts`, `const x${i} = ${i};`);
      }

      const result = await harness.run('analyze agentic --force');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('large number of files');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(totalSqaaFilesSent(sqaaCalls)).toBe(51);
    },
    { timeout: 30000 },
  );

  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
  ])(
    'prints a non-interactive hint before the large change set confirmation only for a detected AI agent without --force (isAgent=%s, isInteractive=%s, expectedShownPrompt=%s)',
    async (isAgent, isInteractive, expectedShownPrompt) => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      for (let i = 1; i <= 51; i++) {
        harness.cwd.writeFile(`file${i}.ts`, `const x${i} = ${i};`);
      }

      const extraEnv = {
        SONARQUBE_CLI_MOCK_TTY: '1',
        ...(isAgent ? { CLAUDECODE: '1' } : {}),
      };
      let result: CliResult;
      if (isInteractive) {
        const session = harness.runInteractive('analyze agentic', { extraEnv });
        await session.accept('Do you wish to proceed?');
        result = await session.waitFinish();
      } else {
        result = await harness.run('analyze agentic --force', { extraEnv });
      }

      expect(result.exitCode).toBe(0);
      if (expectedShownPrompt) {
        expectAgentPromptHint(result.stdout, 'sonar analyze --force');
      } else {
        expectNoAgentPromptHint(result.stdout);
      }
    },
    { timeout: 30000 },
  );

  it(
    'does not print a non-interactive hint for a detected AI agent when the change set is below the large-set threshold',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');

      const result = await harness.run('analyze agentic', {
        extraEnv: { SONARQUBE_CLI_MOCK_TTY: '1', CLAUDECODE: '1' },
      });

      expect(result.exitCode).toBe(0);
      expectNoAgentPromptHint(result.stdout);
    },
    { timeout: 30000 },
  );

  it(
    'splits on 413 using server-reported payload limits',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .withSqaaPayloadLimit({ maxRequestSize: 5 * 1024 * 1024 })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      const largeContent = 'x'.repeat(4 * 1024 * 1024);
      harness.cwd.writeFile('large-a.ts', largeContent);
      harness.cwd.writeFile('large-b.ts', largeContent);
      harness.cwd.writeFile('large-c.ts', largeContent);

      const result = await harness.run('analyze agentic --force');

      expect(result.exitCode).toBe(0);
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(4);
      expect(sqaaRequestFileCount(sqaaCalls[0]?.body)).toBe(3);
      for (const call of sqaaCalls.slice(1)) {
        expect(sqaaRequestFileCount(call.body)).toBe(1);
      }
      expect(allSqaaRequestsUseDeep(sqaaCalls)).toBe(true);
    },
    { timeout: 60000 },
  );

  it(
    '--staged: analyzes only staged files',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      stageFile(harness.cwd.path, 'staged.ts', 'const s = 1;');
      // Unstaged modification — should not be included
      harness.cwd.writeFile('unstaged.ts', 'const u = 1;');

      const result = await harness.run('analyze agentic --staged');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
    },
    { timeout: 15000 },
  );

  it(
    '--staged: exits with code 0 and no API call when nothing is staged',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');

      const result = await harness.run('analyze agentic --staged');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('no files in the change set');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    '--base <branch>: analyzes files changed vs base branch',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      // Establish a base commit on master
      commitFile(harness.cwd.path, 'base.ts', 'const base = 1;');
      // Create a feature branch and add a new file
      git(['checkout', '-b', 'feature'], harness.cwd.path);
      commitFile(harness.cwd.path, 'feature.ts', 'const f = 1;');

      const result = await harness.run('analyze agentic --base master');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 51 when issues are found in change-set',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({
          issues: [{ rule: 'ts:S1234', message: 'Fix this', startLine: 1 }],
        })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('dirty.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(51);
      expect(result.stdout + result.stderr).toContain('Fix this');
    },
    { timeout: 15000 },
  );

  it(
    'calls SQAA on SonarQube Server in change-set mode',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, undefined, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('app.ts', 'const a = 1;');

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(0);
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 1 when no project is configured in change-set mode',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      // Cloud auth but no extension registered → no projectKey in registry → error
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('app.ts', 'const a = 1;');

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain(
        'Vortex analysis requires a project, but none is configured for this directory.',
      );
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 0 and skips agentic gracefully for the bare `analyze` command when no project is configured',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      // Cloud auth but no extension registered. The bare `analyze` catch-all must
      // still skip agentic gracefully (Option A) rather than failing the command.
      harness.withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('app.ts', 'const a = 1;');

      const result = await harness.run('analyze');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain(
        'Vortex analysis skipped: no project configured',
      );
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'excludes binary files from the change set',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      // Write a file with a NUL byte — detected as binary and excluded
      writeFileSync(join(harness.cwd.path, 'image.bin'), Buffer.from([0x89, 0x50, 0x00, 0x4e]));

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(0);
      // Binary file shown as IGNORED — no files to analyze
      expect(result.stdout + result.stderr).toContain('All change set files were excluded');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'excludes files that exceed the 10 MB size limit',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      // Write a file slightly over 10 MB
      writeFileSync(join(harness.cwd.path, 'huge.ts'), Buffer.alloc(10 * 1024 * 1024 + 1, 'a'));

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(0);
      // Oversized file shown as IGNORED — no files to analyze
      expect(result.stdout + result.stderr).toContain('All change set files were excluded');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'does not report "No issues found" when the API returned errors for every file',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({
          issues: [],
          errors: [{ code: 'NOT_ENTITLED', message: 'Organization is not entitled to SQAA' }],
        })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      stageFile(harness.cwd.path, 'staged.ts', 'const s = 1;');

      const result = await harness.run('analyze agentic --staged');

      const output = result.stdout + result.stderr;
      expect(output).toContain('NOT_ENTITLED');
      // No issues were reported, so exit code must not be 51.
      expect(result.exitCode).not.toBe(51);
      // When the server returned errors for every file, don't mislead the user with "clean".
      expect(output).not.toContain('No issues found');
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 1 when the cwd is not a git repository',
    async () => {
      // Create a second harness whose cwd is not a git repo (no initGitRepo called).
      const bareHarness = await TestHarness.create();
      const server = await bareHarness.newFakeServer().withAuthToken(VALID_TOKEN).start();

      bareHarness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(bareHarness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      bareHarness.cwd.writeFile('app.ts', 'const a = 1;');

      const result = await bareHarness.run('analyze agentic');

      await bareHarness.dispose();

      // resolveChangeSet → resolveRepoRoot fails outside a git repo → CommandFailedError → exit 1
      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('Not inside a git repository');
    },
    { timeout: 15000 },
  );
});

describe('verify — change-set mode (no --file)', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'default mode: analyzes untracked files and reports no issues',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('new.ts', 'const x = 1;');

      const result = await harness.run('verify');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      expect(result.stderr).toContain('deprecated');
      expect(result.stderr).toContain('sonar analyze');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
    },
    { timeout: 15000 },
  );

  it(
    '--staged: analyzes only staged files',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      stageFile(harness.cwd.path, 'staged.ts', 'const s = 1;');
      harness.cwd.writeFile('unstaged.ts', 'const u = 1;');

      const result = await harness.run('verify --staged');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No issues found');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      // Only staged.ts is sent — unstaged.ts is excluded
      expect(sqaaCalls).toHaveLength(1);
    },
    { timeout: 15000 },
  );

  it(
    'warns but auto-proceeds in non-TTY when change set exceeds the large-set threshold',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      for (let i = 1; i <= 51; i++) {
        harness.cwd.writeFile(`file${i}.ts`, `const x${i} = ${i};`);
      }

      const result = await harness.run('verify');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('large number of files (51)');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(sqaaRequestFileCount(sqaaCalls[0].body)).toBe(51);
      expect(allSqaaRequestsUseDeep(sqaaCalls)).toBe(true);
    },
    { timeout: 30000 },
  );

  it(
    'skips the large change set warning with --force',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      for (let i = 1; i <= 51; i++) {
        harness.cwd.writeFile(`file${i}.ts`, `const x${i} = ${i};`);
      }

      const result = await harness.run('verify --force');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('large number of files');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(totalSqaaFilesSent(sqaaCalls)).toBe(51);
    },
    { timeout: 30000 },
  );
});

describe('analyze agentic — API error codes', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'exits with code 1 and shows rate-limit message on 429',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(429)
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('Rate limit reached');
      expect(result.stdout + result.stderr).toContain('  → Wait a moment and try again.');
    },
    { timeout: 15000 },
  );

  it(
    'retries 3 times on 503 then exits with code 1',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(503)
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('still unavailable');
      expect(result.stdout).toContain('Server busy');
      expect(result.stdout + result.stderr).toContain(
        '  → Check your network connection and try again later.',
      );
      // 4 total attempts: 1 initial + 3 retries
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(4);
    },
    { timeout: 15000 },
  );

  it.each([false, true])(
    'keeps single-file JSON parseable after retries (exhausted: %s)',
    async (exhausted) => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .withSqaaStatusSequence(exhausted ? [503, 503, 503, 503] : [503, 200])
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());
      harness.cwd.writeFile('src/index.ts', 'const x = 1;');
      const result = await harness.run('analyze agentic --file src/index.ts --format json');
      const report = JSON.parse(result.stdout);
      expect(result.exitCode).toBe(exhausted ? 1 : 0);
      expect(report.summary.totalFailures).toBe(exhausted ? 1 : 0);
      expect(result.stdout).not.toContain('Server busy');
      expect(server.getRecordedRequests().filter((r) => r.path.endsWith('/analyses'))).toHaveLength(
        exhausted ? 4 : 2,
      );
    },
  );

  it('preserves single-file failures and one-file changeset skips on a global outage', async () => {
    const server = await harness
      .newFakeServer()
      .withAuthToken(VALID_TOKEN)
      .withSqaaStatusCode(503)
      .start();
    harness
      .state()
      .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
      .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());
    initGitRepo(harness.cwd.path);
    commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
    harness.cwd.writeFile('a.ts', 'const a = 1;');
    const single = await harness.run('analyze agentic --file a.ts --format json');
    const changeset = await harness.run('analyze agentic --format json');
    expect(single.exitCode).toBe(1);
    expect(changeset.exitCode).toBe(1);
    expect(JSON.parse(single.stdout).summary).toEqual({
      totalIssues: 0,
      totalErrors: 0,
      totalFailures: 1,
      totalSkipped: 0,
    });
    expect(JSON.parse(changeset.stdout).summary).toEqual({
      totalIssues: 0,
      totalErrors: 0,
      totalFailures: 0,
      totalSkipped: 1,
    });
    expect(JSON.parse(single.stdout).globalError.kind).toBe('unavailable');
    expect(JSON.parse(changeset.stdout).globalError.kind).toBe('unavailable');
  });

  it(
    'retries 503 per chunk in change-set mode',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(503)
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      initGitRepo(harness.cwd.path);
      commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
      harness.cwd.writeFile('a.ts', 'const a = 1;');
      harness.cwd.writeFile('b.ts', 'const b = 2;');

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('Server busy');
      // One chunk with two files: 1 initial + 3 retries = 4 attempts.
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(4);
      expect(sqaaRequestFileCount(sqaaCalls[0].body)).toBe(2);
      expect(result.stdout).toContain('a.ts');
      expect(result.stdout).toContain('b.ts');
      expect(result.stdout).toContain('[SKIPPED]');
      expect(result.stdout).not.toContain('✗');
      // Skipped files aren't counted as failures (they were never analyzed), and the
      // footer must not falsely claim success via the "No issues found" checkmark.
      expect(result.stdout).toContain('2 files analyzed');
      expect(result.stdout).not.toContain('No issues found');
      expect(result.stdout).not.toContain('failures');
    },
    { timeout: 15000 },
  );

  it(
    'outputs errors to stderr and results to stdout',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [{ rule: 'ts:S1135', message: 'TODO', startLine: 1 }] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', '// TODO: fix\nconst x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(51);
      // Issue details are on stdout.
      expect(result.stdout).toContain('TODO');
      // No Sonar error text should appear on stdout.
      expect(result.stdout).not.toContain('❌ Vortex analysis failed');
    },
    { timeout: 15000 },
  );
});

describe('analyze agentic — SQAA 403 (Vortex unavailable)', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'exits 1 with an entitlement-loss message when the 403 re-checks to not_entitled',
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
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('not available on this connection');
      expect(output).toContain(VORTEX_PRODUCT_URL);
      // The explicit command never suggests re-running integrate.
      expect(output).not.toContain('remove the analysis hooks');
    },
    { timeout: 15000 },
  );

  it(
    'exits 1 with a usage-limit message (no integrate hint) when the 403 re-checks to over_consumption',
    async () => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(403)
        .withVortexEntitlement(TEST_ORG, TEST_ORG_UUID, { allowed: false, hasEntitlement: true })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('usage limit');
      expect(output).not.toContain('sonar integrate');
    },
    { timeout: 15000 },
  );

  it(
    'exits 1 with an entitlement-loss message when the 403 re-checks to not_entitled (multi-file)',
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
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('a.ts', 'const a = 1;');
      harness.cwd.writeFile('b.ts', 'const b = 2;');

      const result = await harness.run('analyze agentic --file a.ts --file b.ts');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('not available on this connection');
      expect(output).toContain(VORTEX_PRODUCT_URL);
      // The explicit command never suggests re-running integrate.
      expect(output).not.toContain('remove the analysis hooks');
    },
    { timeout: 15000 },
  );

  it(
    'exits 1 with a usage-limit message (no integrate hint) when the 403 re-checks to over_consumption (multi-file)',
    async () => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(403)
        .withVortexEntitlement(TEST_ORG, TEST_ORG_UUID, { allowed: false, hasEntitlement: true })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('a.ts', 'const a = 1;');
      harness.cwd.writeFile('b.ts', 'const b = 2;');

      const result = await harness.run('analyze agentic --file a.ts --file b.ts');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('usage limit');
      expect(output).not.toContain('sonar integrate');
    },
    { timeout: 15000 },
  );
});

describe('analyze agentic — --format json', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'outputs valid JSON report for a clean single file',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts --format json');

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as {
        files: { path: string; issues: unknown[] }[];
        ignored: unknown[];
        failures: unknown[];
        summary: { totalIssues: number; totalFailures: number };
      };
      expect(report.files).toHaveLength(1);
      expect(report.files[0].path).toBe('src/index.ts');
      expect(report.files[0].issues).toHaveLength(0);
      expect(report.ignored).toHaveLength(0);
      expect(report.failures).toHaveLength(0);
      expect(report.summary.totalIssues).toBe(0);
      expect(report.summary.totalFailures).toBe(0);
    },
    { timeout: 15000 },
  );

  it(
    'outputs valid JSON report with issues for single file',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({
          issues: [{ rule: 'ts:S1135', message: 'Fix this TODO', startLine: 1 }],
        })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', '// TODO: fix\nconst x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts --format json');

      expect(result.exitCode).toBe(51);
      const report = JSON.parse(result.stdout) as {
        files: { path: string; issues: { rule: string; message: string }[] }[];
        summary: { totalIssues: number };
      };
      expect(report.files[0].issues).toHaveLength(1);
      expect(report.files[0].issues[0].rule).toBe('ts:S1135');
      expect(report.summary.totalIssues).toBe(1);
    },
    { timeout: 15000 },
  );

  it(
    'outputs an empty JSON report when the change set is empty',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');

      const result = await harness.run('analyze agentic --format json');

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as {
        files: unknown[];
        ignored: unknown[];
        failures: unknown[];
        summary: { totalIssues: number; totalFailures: number };
      };
      expect(report.files).toHaveLength(0);
      expect(report.ignored).toHaveLength(0);
      expect(report.failures).toHaveLength(0);
      expect(report.summary.totalIssues).toBe(0);
      expect(report.summary.totalFailures).toBe(0);
    },
    { timeout: 15000 },
  );

  it(
    'outputs a JSON report listing the ignored files when all change-set files are excluded',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      writeFileSync(join(harness.cwd.path, 'image.bin'), Buffer.alloc(1));

      const result = await harness.run('analyze agentic --format json');

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as {
        files: unknown[];
        ignored: { path: string; reason: string }[];
      };
      expect(report.files).toHaveLength(0);
      expect(report.ignored).toEqual([{ path: 'image.bin', reason: 'binary' }]);
    },
    { timeout: 15000 },
  );

  it(
    'outputs valid JSON report for change-set mode with ignored files',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      harness.cwd.writeFile('src/index.ts', 'const x = 1;');
      // Binary file — should appear in ignored
      writeFileSync(join(harness.cwd.path, 'image.bin'), Buffer.from([0x89, 0x50, 0x00, 0x4e]));

      const result = await harness.run('analyze agentic --format json');

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as {
        files: { path: string }[];
        ignored: { path: string; reason: string }[];
        failures: unknown[];
        summary: { totalIssues: number; totalFailures: number };
      };
      expect(report.files).toHaveLength(1);
      expect(report.files[0].path).toBe('src/index.ts');
      expect(report.ignored).toHaveLength(1);
      expect(report.ignored[0].reason).toBe('binary');
      expect(report.failures).toHaveLength(0);
      expect(report.summary.totalIssues).toBe(0);
    },
    { timeout: 15000 },
  );

  it(
    'JSON report lists all files as failures when a chunk fails (no per-file skip bucket)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(429)
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      for (let i = 1; i <= 51; i++) {
        harness.cwd.writeFile(`file${i}.ts`, `const x${i} = ${i};`);
      }

      const result = await harness.run('analyze agentic --format json');

      expect(result.exitCode).toBe(1);
      expect(result.stderr).not.toContain('large number of files');

      const report = JSON.parse(result.stdout) as {
        files: unknown[];
        failures: { path: string; message: string }[];
        skipped: string[];
        summary: { totalIssues: number; totalFailures: number; totalSkipped: number };
      };
      expect(report.failures).toHaveLength(51);
      expect(report.skipped).toHaveLength(0);
      expect(report.summary.totalSkipped).toBe(0);
      expect(report.files.length + report.failures.length + report.skipped.length).toBe(51);
    },
    { timeout: 30000 },
  );

  it(
    'JSON report surfaces API error as failure entry for single file (--file --format json)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(HTTP_TOO_MANY_REQUESTS)
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts --format json');

      expect(result.exitCode).toBe(1);
      const report = JSON.parse(result.stdout) as {
        files: unknown[];
        failures: { path: string; message: string }[];
        summary: { totalIssues: number; totalFailures: number };
      };
      expect(report.files).toHaveLength(0);
      expect(report.failures).toHaveLength(1);
      expect(report.failures[0].path).toBe('src/index.ts');
      expect(report.failures[0].message).toBeTruthy();
      expect(report.summary.totalFailures).toBe(1);
    },
    { timeout: 15000 },
  );

  it(
    'single oversized file exits 1 with structured 413 message (--file)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .withSqaaPayloadLimit({ maxRequestSize: 64 })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('large.ts', 'x'.repeat(256));

      const result = await harness.run('analyze agentic --file large.ts');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('Request payload too large');
      expect(output).toContain('→ Reduce file sizes');
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
    },
    { timeout: 15000 },
  );

  it(
    'does not attach the request-parameters hint to an empty 413 response',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(413, '')
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain('413 Payload Too Large');
      expect(result.stdout + result.stderr).not.toContain('Check the request parameters');
    },
    { timeout: 15000 },
  );

  it('prepares the same changeset and exclusions for direct and combined reports', async () => {
    const server = await harness
      .newFakeServer()
      .withAuthToken(VALID_TOKEN)
      .withSqaaResponse({ issues: [] })
      .start();
    harness
      .state()
      .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
      .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());
    harness.cwd.writeFile('src/a.ts', 'const a = 1;');
    harness.cwd.writeFile('image.bin', '\0binary');
    const direct = await harness.run('analyze agentic --format json');
    const combined = await harness.run('analyze --format json');
    expect(direct.exitCode).toBe(0);
    expect(combined.exitCode).toBe(0);
    const report = JSON.parse(direct.stdout);
    expect(JSON.parse(combined.stdout).agentic).toEqual(report);
    expect(report.analysisDepth).toBe('DEEP');
    expect(report.ignored).toEqual([{ path: 'image.bin', reason: 'binary' }]);
    expect(report.files.map((file: { path: string }) => file.path)).toEqual(['src/a.ts']);
  });

  it.each([false, true])(
    'prepares the same explicit files for direct and combined reports (multiple files: %s)',
    async (multiple) => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());
      harness.cwd.writeFile('src/a.ts', 'const a = 1;');
      harness.cwd.writeFile('src/b.ts', 'const b = 2;');
      const args = `--file src/a.ts ${multiple ? '--file src/b.ts' : ''} --format json`;
      const direct = await harness.run(`analyze agentic ${args}`);
      const combined = await harness.run(`analyze ${args}`);
      expect(direct.exitCode).toBe(0);
      expect(combined.exitCode).toBe(0);
      const report = JSON.parse(direct.stdout);
      expect(JSON.parse(combined.stdout).agentic).toEqual(report);
      expect(report.analysisDepth).toBe(multiple ? 'DEEP' : 'STANDARD');
      expect(report.files.map((file: { path: string }) => file.path)).toEqual(
        multiple ? ['src/a.ts', 'src/b.ts'] : ['src/a.ts'],
      );
      expect(report.files.every((file: { project: string }) => file.project === TEST_PROJECT)).toBe(
        true,
      );
    },
  );

  it(
    'reports globalError with the resolved entitlement-loss message when the 403 re-checks to not_entitled',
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
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts --format json');

      expect(result.exitCode).toBe(1);
      const report = JSON.parse(result.stdout) as {
        globalError?: { kind: string; message: string };
      };
      expect(report.globalError?.kind).toBe('forbidden');
      expect(report.globalError?.message).toContain('not available on this connection');
      expect(report.globalError?.message).toContain(VORTEX_PRODUCT_URL);
    },
    { timeout: 15000 },
  );

  it(
    'reports globalError with the resolved entitlement-loss message when the 403 re-checks to not_entitled (multi-file)',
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
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('a.ts', 'const a = 1;');
      harness.cwd.writeFile('b.ts', 'const b = 2;');

      const result = await harness.run('analyze agentic --file a.ts --file b.ts --format json');

      expect(result.exitCode).toBe(1);
      const report = JSON.parse(result.stdout) as {
        globalError?: { kind: string; message: string };
      };
      expect(report.globalError?.kind).toBe('forbidden');
      expect(report.globalError?.message).toContain('not available on this connection');
      expect(report.globalError?.message).toContain(VORTEX_PRODUCT_URL);
    },
    { timeout: 15000 },
  );

  it(
    'reports globalError with the resolved usage-limit message when the 403 re-checks to over_consumption',
    async () => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(403)
        .withVortexEntitlement(TEST_ORG, TEST_ORG_UUID, { allowed: false, hasEntitlement: true })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('src/index.ts', 'const x = 1;');

      const result = await harness.run('analyze agentic --file src/index.ts --format json');

      expect(result.exitCode).toBe(1);
      const report = JSON.parse(result.stdout) as {
        globalError?: { kind: string; message: string };
      };
      expect(report.globalError?.kind).toBe('forbidden');
      expect(report.globalError?.message).toContain('usage limit');
    },
    { timeout: 15000 },
  );

  it.each([false, true])(
    'resolves the same 403 explanation in direct and combined JSON (multiple files: %s)',
    async (multiple) => {
      const server = await harness
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(403)
        .withVortexEntitlement(TEST_ORG, TEST_ORG_UUID, { allowed: false, hasEntitlement: true })
        .start();
      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());
      harness.cwd.writeFile('a.ts', 'const a = 1;');
      harness.cwd.writeFile('b.ts', 'const b = 2;');
      const args = `--file a.ts ${multiple ? '--file b.ts' : ''} --format json`;
      const direct = await harness.run(`analyze agentic ${args}`);
      const combined = await harness.run(`analyze ${args}`);
      expect(direct.exitCode).toBe(1);
      expect(combined.exitCode).toBe(1);
      expect(JSON.parse(combined.stdout).agentic.globalError).toEqual(
        JSON.parse(direct.stdout).globalError,
      );
      expect(JSON.parse(combined.stdout).agentic.globalError.message).toContain('usage limit');
      const entitlementCalls = server
        .getRecordedRequests()
        .filter((r) => r.path.includes('/org-entitlement/'));
      expect(entitlementCalls).toHaveLength(2);
    },
  );

  it(
    'reports globalError with the raw error message for a 503 service outage',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaStatusCode(503)
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      harness.cwd.writeFile('a.ts', 'const a = 1;');
      harness.cwd.writeFile('b.ts', 'const b = 2;');

      const result = await harness.run('analyze agentic --file a.ts --file b.ts --format json');

      expect(result.exitCode).toBe(1);
      const report = JSON.parse(result.stdout) as {
        globalError?: { kind: string; message: string };
        failures: Array<{ path: string; message: string }>;
        skipped: string[];
      };
      expect(report.globalError?.kind).toBe('unavailable');
      expect(report.globalError?.message).toContain('still unavailable');
      expect(report.failures).toEqual([]);
      expect(report.skipped).toEqual(['a.ts', 'b.ts']);
    },
    { timeout: 15000 },
  );
});

describe('analyze agentic — running from a subdirectory', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'resolves repo-root project key and full change set when invoked from a subdirectory',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        // Extension is registered against the repo root, just like `sonar integrate claude` does.
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      // One change above and one below the subdirectory, so we cover both
      // sides of the previous join(cwd, repoRelativePath) bug.
      harness.cwd.writeFile('top-level.ts', 'export const a = 1;');
      harness.cwd.writeFile('src/ui/inside.ts', 'export const b = 2;');

      const subdir = join(harness.cwd.path, 'src', 'ui');
      const result = await harness.run('analyze agentic', { cwd: subdir });

      expect(result.exitCode).toBe(0);
      const output = result.stdout + result.stderr;
      // Project must still be found — no fallthrough to the "no project configured" warning.
      expect(output).not.toContain('no project configured');
      expect(output).toContain('No issues found');

      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(sqaaRequestFileCount(sqaaCalls[0].body)).toBe(2);
      expect(allSqaaRequestsUseDeep(sqaaCalls)).toBe(true);

      const request = parseSqaaRequestBody(sqaaCalls[0].body);
      const filePaths = (request.files ?? []).map((f) => f.path).sort();
      expect(filePaths).toEqual(['src/ui/inside.ts', 'top-level.ts']);
    },
    { timeout: 15000 },
  );

  it(
    'handles paths containing whitespace via -z parsing',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .start();

      harness
        .state()
        .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
        .withSqaaFeature(harness.cwd.path, TEST_PROJECT, TEST_ORG, server.baseUrl());

      commitFile(harness.cwd.path, 'README.md', 'hello');
      // Filename with a space — would be corrupted by the previous `.trim()`-based parser.
      harness.cwd.writeFile('with space.ts', 'export const x = 1;');

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(0);
      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      expect(sqaaRequestFirstFilePath(sqaaCalls[0].body)).toBe('with space.ts');
    },
    { timeout: 15000 },
  );
});

describe('analyze agentic — project root below the repository root', () => {
  const OTHER_PROJECT = 'other-project';
  let harness: TestHarness;
  let projectRoot: string;
  let projectSubdir: string;

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
    commitFile(harness.cwd.path, 'README.md', 'hello');
    projectRoot = join(harness.cwd.path, 'pkg');
    projectSubdir = join(projectRoot, 'src');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  async function startServer(issues: SqaaIssueConfig[] = []) {
    const server = await harness
      .newFakeServer()
      .withAuthToken(VALID_TOKEN)
      .withSqaaResponse({ issues })
      .start();
    harness
      .state()
      .withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG)
      .withSqaaFeature(projectRoot, TEST_PROJECT, TEST_ORG, server.baseUrl());
    return server;
  }

  function sqaaCallsOf(server: Awaited<ReturnType<typeof startServer>>) {
    return server
      .getRecordedRequests()
      .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
  }

  it(
    'sends a single --file relative to the project root and reports it relative to cwd',
    async () => {
      const server = await startServer([{ rule: 'ts:S1135', message: 'Fix this TODO' }]);
      harness.cwd.writeFile('pkg/src/a.ts', '// TODO\n');

      const result = await harness.run('analyze agentic --file a.ts --format json', {
        cwd: projectSubdir,
      });

      const sqaaCalls = sqaaCallsOf(server);
      expect(sqaaCalls).toHaveLength(1);
      expect(sqaaRequestFirstFilePath(sqaaCalls[0].body)).toBe('src/a.ts');
      const report = JSON.parse(result.stdout) as {
        files: { path: string; issues: { filePath: string }[] }[];
      };
      expect(report.files[0].path).toBe('a.ts');
      expect(report.files[0].issues[0].filePath).toBe('a.ts');
    },
    { timeout: 15000 },
  );

  it(
    'sends multiple --file paths relative to the project root',
    async () => {
      const server = await startServer();
      harness.cwd.writeFile('pkg/src/a.ts', 'export const a = 1;');
      harness.cwd.writeFile('pkg/src/b.ts', 'export const b = 2;');

      const result = await harness.run('analyze agentic --file a.ts --file b.ts', {
        cwd: projectSubdir,
      });

      expect(result.exitCode).toBe(0);
      const sqaaCalls = sqaaCallsOf(server);
      expect(sqaaCalls).toHaveLength(1);
      const sentPaths = (parseSqaaRequestBody(sqaaCalls[0].body).files ?? []).map((f) => f.path);
      expect(sentPaths.sort()).toEqual(['src/a.ts', 'src/b.ts']);
    },
    { timeout: 15000 },
  );

  it(
    'rejects explicit --file paths outside the project root, naming all of them',
    async () => {
      const server = await startServer();
      // A repo-root config whose `path` points at the project, so running from the repo root
      // resolves `pkg` as the project root while sibling files are still inside cwd.
      harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          project: {
            serverUrl: server.baseUrl(),
            organization: TEST_ORG,
            projectKey: TEST_PROJECT,
            path: 'pkg',
          },
        }),
      );
      harness.cwd.writeFile('pkg/src/a.ts', 'export const a = 1;');
      harness.cwd.writeFile('other/b.ts', 'export const b = 2;');
      harness.cwd.writeFile('c.ts', 'export const c = 3;');

      const result = await harness.run(
        'analyze agentic --file other/b.ts --file pkg/src/a.ts --file c.ts',
      );

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(`Files must be inside the project root`);
      expect(result.stderr).toContain('other/b.ts');
      expect(result.stderr).toContain('c.ts');
      expect(result.stderr).not.toContain('pkg/src/a.ts');
      expect(sqaaCallsOf(server)).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'sends change-set paths relative to the project root and ignores files outside it',
    async () => {
      const server = await startServer([{ rule: 'ts:S1135', message: 'Fix this TODO' }]);
      harness.cwd.writeFile('pkg/src/a.ts', '// TODO\n');
      harness.cwd.writeFile('other/b.ts', 'export const b = 2;');

      const result = await harness.run('analyze agentic --format json', { cwd: projectSubdir });

      const sqaaCalls = sqaaCallsOf(server);
      expect(sqaaCalls).toHaveLength(1);
      const sentPaths = (parseSqaaRequestBody(sqaaCalls[0].body).files ?? []).map((f) => f.path);
      expect(sentPaths).toEqual(['src/a.ts']);
      const report = JSON.parse(result.stdout) as {
        files: { path: string; issues: { filePath: string }[] }[];
        ignored: { path: string; reason: string }[];
      };
      expect(report.files.map((f) => f.path)).toEqual(['pkg/src/a.ts']);
      expect(report.files[0].issues[0].filePath).toBe('pkg/src/a.ts');
      expect(report.ignored).toEqual([{ path: 'other/b.ts', reason: 'outside-project' }]);
    },
    { timeout: 15000 },
  );

  it(
    'skips the run when every change-set file is outside the project root',
    async () => {
      const server = await startServer();
      harness.cwd.writeFile('pkg/src/.keep', '');
      git(['add', 'pkg/src/.keep'], harness.cwd.path);
      git(['commit', '-m', 'keep'], harness.cwd.path);
      harness.cwd.writeFile('other/b.ts', 'export const b = 2;');

      const result = await harness.run('analyze agentic', { cwd: projectSubdir });

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain(
        'All change set files were excluded (binary, oversized, or outside the repository or project)',
      );
      expect(sqaaCallsOf(server)).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'uses the discovered project root when --project names the discovered key',
    async () => {
      const server = await startServer();
      harness.cwd.writeFile('pkg/src/a.ts', 'export const a = 1;');

      await harness.run(`analyze agentic --project ${TEST_PROJECT} --file a.ts`, {
        cwd: projectSubdir,
      });

      const sqaaCalls = sqaaCallsOf(server);
      expect(sqaaCalls).toHaveLength(1);
      expect(sqaaRequestFirstFilePath(sqaaCalls[0].body)).toBe('src/a.ts');
    },
    { timeout: 15000 },
  );

  it(
    'falls back to the repository root when --project names a different key',
    async () => {
      const server = await startServer();
      harness.cwd.writeFile('pkg/src/a.ts', 'export const a = 1;');

      await harness.run(`analyze agentic --project ${OTHER_PROJECT} --file a.ts`, {
        cwd: projectSubdir,
      });

      const sqaaCalls = sqaaCallsOf(server);
      expect(sqaaCalls).toHaveLength(1);
      expect(parseSqaaRequestBody(sqaaCalls[0].body).projectKey).toBe(OTHER_PROJECT);
      expect(sqaaRequestFirstFilePath(sqaaCalls[0].body)).toBe('pkg/src/a.ts');
    },
    { timeout: 15000 },
  );
});

describe('analyze agentic — monorepo with several mapped projects', () => {
  const PROJECT_A = 'app-a';
  const PROJECT_B = 'app-b';
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
    commitFile(harness.cwd.path, 'README.md', 'hello');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  async function startMonorepoServer() {
    const server = await harness
      .newFakeServer()
      .withAuthToken(VALID_TOKEN)
      .withSqaaResponse({ issues: [] })
      .withProject(PROJECT_A)
      .withProject(PROJECT_B)
      .start();
    harness.state().withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
    commitFile(
      harness.cwd.path,
      '.sonar-config.json',
      JSON.stringify({
        projects: [
          {
            serverUrl: server.baseUrl(),
            organization: TEST_ORG,
            projectKey: PROJECT_A,
            path: 'packages/a',
          },
          {
            serverUrl: server.baseUrl(),
            organization: TEST_ORG,
            projectKey: PROJECT_B,
            path: 'packages/b',
          },
        ],
      }),
    );
    harness.cwd.writeFile('packages/a/src/x.ts', 'export const x = 1;');
    harness.cwd.writeFile('packages/b/lib/y.ts', 'export const y = 2;');
    return server;
  }

  /** Paths sent to SQAA, keyed by the project they were sent for. */
  function sentPathsByProject(server: Awaited<ReturnType<typeof startMonorepoServer>>) {
    const sent: Record<string, string[]> = {};
    for (const call of server
      .getRecordedRequests()
      .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses')) {
      const body = parseSqaaRequestBody(call.body);
      sent[body.projectKey ?? ''] = (body.files ?? []).map((f) => f.path);
    }
    return sent;
  }

  it(
    'sends each --file to its own project, relative to that project, from the repository root',
    async () => {
      const server = await startMonorepoServer();

      const result = await harness.run(
        'analyze agentic --file packages/b/lib/y.ts --file packages/a/src/x.ts --format json',
      );

      expect(result.exitCode).toBe(0);
      expect(sentPathsByProject(server)).toEqual({
        [PROJECT_B]: ['lib/y.ts'],
        [PROJECT_A]: ['src/x.ts'],
      });
      const report = JSON.parse(result.stdout) as { files: { path: string }[] };
      expect(report.files.map((f) => f.path)).toEqual([
        'packages/b/lib/y.ts',
        'packages/a/src/x.ts',
      ]);
    },
    { timeout: 15000 },
  );

  it.each(['analyze agentic', 'analyze'])(
    '%s combines exclusions from file collection and project resolution',
    async (command) => {
      const server = await startMonorepoServer();
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile('docs/readme.md', '# docs');
      harness.cwd.writeFile('image.bin', '\0binary');

      const result = await harness.run(`${command} --format json`);

      expect(result.exitCode).toBe(0);
      expect(sentPathsByProject(server)).toEqual({
        [PROJECT_A]: ['src/x.ts'],
        [PROJECT_B]: ['lib/y.ts'],
      });
      const output = JSON.parse(result.stdout);
      const report = (command === 'analyze' ? output.agentic : output) as {
        files: { path: string }[];
        ignored: { path: string; reason: string }[];
      };
      expect(report.files.map((f) => f.path)).toEqual([
        'packages/a/src/x.ts',
        'packages/b/lib/y.ts',
      ]);
      expect(report.ignored).toEqual([
        { path: 'image.bin', reason: 'binary' },
        { path: 'docs/readme.md', reason: 'outside-project' },
      ]);
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it.each(['analyze agentic', 'analyze'])(
    '%s counts only files in resolved groups for the large-run prompt',
    async (command) => {
      const server = await startMonorepoServer();
      harness.state().withSecretsBinaryInstalled();
      for (let i = 0; i < 51; i++) harness.cwd.writeFile(`docs/file${i}.ts`, 'export const x = 1;');

      const result = await harness.run(command, {
        extraEnv: { SONARQUBE_CLI_MOCK_TTY: '1' },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('large number of files');
      expect(sentPathsByProject(server)).toEqual({
        [PROJECT_A]: ['src/x.ts'],
        [PROJECT_B]: ['lib/y.ts'],
      });
    },
    { timeout: SECRETS_SCAN_TEST_TIMEOUT_MS },
  );

  it(
    'records one CliTargetProjectResolved per analyzed project alongside a single CliCommandExecuted',
    async () => {
      await startMonorepoServer();
      harness.state().withTelemetryEnabled();

      const result = await harness.run(
        'analyze agentic --file packages/a/src/x.ts --file packages/b/lib/y.ts',
      );

      expect(result.exitCode).toBe(0);
      const commands = readCommandEvents(harness.sonarUserHome.path);
      expect(commands).toHaveLength(1);
      const [command] = commands;
      expect(command.event_payload.target_project_count).toBe(2);
      expect(command.event_payload.project_uuid).toBeNull();
      expect(command.event_payload.connection_type).not.toBeNull();

      const targetProjects = readTargetProjectResolvedEvents(harness.sonarUserHome.path);
      expect(
        targetProjects.map((targetProject) => targetProject.event_payload.project_uuid),
      ).toEqual([`AY${PROJECT_A}legacy`, `AY${PROJECT_B}legacy`]);
      for (const { event_payload: targetProject } of targetProjects) {
        expect(targetProject.invocation_id).toBe(command.event_payload.invocation_id);
        expect(targetProject.command).toBe('analyze');
        expect(targetProject.subcommand).toBe('agentic');
        expect(targetProject.connection_type).not.toBeNull();
      }
    },
    { timeout: 15000 },
  );

  it(
    'groups the text report under a header per project when run from the repository root',
    async () => {
      await startMonorepoServer();

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(0);
      const output = result.stdout;
      const headerA = output.indexOf('app-a · 1 file · 0 issues');
      const headerB = output.indexOf('app-b · 1 file · 0 issues');
      expect(headerA).toBeGreaterThanOrEqual(0);
      expect(headerB).toBeGreaterThan(headerA);
      expect(output.indexOf('packages/a/src/x.ts')).toBeGreaterThan(headerA);
      expect(output.indexOf('packages/a/src/x.ts')).toBeLessThan(headerB);
      expect(output.indexOf('packages/b/lib/y.ts')).toBeGreaterThan(headerB);
    },
    { timeout: 15000 },
  );

  it(
    'lists files owned by no project under their own Not analyzed section, after the last project',
    async () => {
      await startMonorepoServer();
      harness.cwd.writeFile('docs/readme.md', '# docs');

      const result = await harness.run('analyze agentic');

      expect(result.exitCode).toBe(0);
      const output = result.stdout;
      const ignoredHeader = output.indexOf('Not analyzed · 1 file');
      expect(ignoredHeader).toBeGreaterThan(output.indexOf('packages/b/lib/y.ts'));
      expect(output.indexOf('docs/readme.md')).toBeGreaterThan(ignoredHeader);
      expect(output).toContain('[IGNORED: not in a mapped project]');
    },
    { timeout: 15000 },
  );

  it(
    'shows no project header when only one project is analyzed',
    async () => {
      await startMonorepoServer();

      const result = await harness.run('analyze agentic', {
        cwd: join(harness.cwd.path, 'packages/a'),
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('packages/a/src/x.ts');
      expect(result.stdout).not.toContain('app-a ·');
    },
    { timeout: 15000 },
  );

  it(
    'tags each JSON file entry with the project it was analyzed against',
    async () => {
      await startMonorepoServer();

      const result = await harness.run('analyze agentic --format json');

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout) as { files: { path: string; project?: string }[] };
      expect(report.files.map((f) => [f.path, f.project])).toEqual([
        ['packages/a/src/x.ts', PROJECT_A],
        ['packages/b/lib/y.ts', PROJECT_B],
      ]);
    },
    { timeout: 15000 },
  );

  it(
    'pins every file to --project and still relativizes to that project’s own root',
    async () => {
      const server = await startMonorepoServer();

      const result = await harness.run(
        `analyze agentic --project ${PROJECT_A} --file packages/a/src/x.ts`,
      );

      expect(result.exitCode).toBe(0);
      expect(sentPathsByProject(server)).toEqual({ [PROJECT_A]: ['src/x.ts'] });
    },
    { timeout: 15000 },
  );

  it.each([
    ['its root', 'packages/a'],
    ['a subdirectory of it', 'packages/a/src'],
  ])(
    'analyzes only the closest project when run from %s, ignoring the others',
    async (_where, cwdSubpath) => {
      const server = await startMonorepoServer();

      const result = await harness.run('analyze agentic --format json', {
        cwd: join(harness.cwd.path, cwdSubpath),
      });

      expect(result.exitCode).toBe(0);
      expect(sentPathsByProject(server)).toEqual({ [PROJECT_A]: ['src/x.ts'] });
      const report = JSON.parse(result.stdout) as {
        files: { path: string }[];
        ignored: { path: string; reason: string }[];
      };
      expect(report.files.map((f) => f.path)).toEqual(['packages/a/src/x.ts']);
      expect(report.ignored).toEqual([{ path: 'packages/b/lib/y.ts', reason: 'outside-project' }]);
    },
    { timeout: 15000 },
  );

  it(
    'rejects an explicit --file owned by no project, naming the roots it was matched against',
    async () => {
      const server = await startMonorepoServer();
      harness.cwd.writeFile('docs/readme.md', '# docs');

      const result = await harness.run(
        'analyze agentic --file docs/readme.md --file packages/a/src/x.ts',
      );

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('Files must be inside one of the project roots');
      expect(result.stderr).toContain('docs/readme.md');
      expect(result.stderr).not.toContain('packages/a/src/x.ts');
      expect(sentPathsByProject(server)).toEqual({});
    },
    { timeout: 15000 },
  );
});

const REMOTE_URL = 'https://github.com/example/remote-bound.git';

describe('analyze agentic — project bound only through the git remote', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
    commitFile(harness.cwd.path, 'README.md', 'hello');
    git(['remote', 'add', 'origin', REMOTE_URL], harness.cwd.path);
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'anchors the project at the repository root, so a subdirectory run keeps the whole change set',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withSqaaResponse({ issues: [] })
        .withGitRemoteBinding(REMOTE_URL, TEST_PROJECT)
        .start();
      harness.state().withAuth(server.baseUrl(), VALID_TOKEN, TEST_ORG);
      harness.cwd.writeFile('pkg/src/a.ts', 'export const a = 1;');
      harness.cwd.writeFile('other/b.ts', 'export const b = 2;');

      const result = await harness.run('analyze agentic --format json', {
        cwd: join(harness.cwd.path, 'pkg/src'),
      });

      const sqaaCalls = server
        .getRecordedRequests()
        .filter((r) => r.path === '/a3s-analysis/analyses' || r.path === '/api/v2/a3s/analyses');
      expect(sqaaCalls).toHaveLength(1);
      const body = parseSqaaRequestBody(sqaaCalls[0].body);
      expect(body.projectKey).toBe(TEST_PROJECT);
      expect((body.files ?? []).map((f) => f.path).sort()).toEqual(['other/b.ts', 'pkg/src/a.ts']);
      const report = JSON.parse(result.stdout) as { ignored: unknown[] };
      expect(report.ignored).toEqual([]);
    },
    { timeout: 15000 },
  );
});
