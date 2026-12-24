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

// Integration tests for `analyze secrets`.
//
// Note: hardcoded token below is an intentional test fixture for the secret scanner.
// sonar-ignore-next-line S6769

import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { detectPlatform } from '@/core/host/environment/platform-detector.ts';
import { buildLocalBinaryName } from '@/core/host/install/secrets.ts';

import {
  readStatsAggregate,
  readStatsEvents,
  readStatsRuleDescriptions,
} from '../../../_common/stats-helpers.ts';
import { readAnalysisEvents } from '../../../_common/telemetry-helpers';
import { IS_WINDOWS, TestHarness } from '../../harness';
import { readScaScannerInvocations, readSecretsScanArgvs } from '../../harness/recording-stub.ts';
import { commitFile, initGitRepo, stageFile } from '../hook/git-test-helpers';

// Hardcoded test token — intentional fixture for secret detection, not a real credential
// sonar-ignore-next-line S6769
const GITHUB_TEST_TOKEN = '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';
// Reported only once both the entropy and the known-fake-secret filters are off.
const PLACEHOLDER_GITHUB_TOKEN = `ghp_${'a'.repeat(36)}`;
const CLEAN_CONTENT = 'const greeting = "hello world";';
const VALID_TOKEN = 'integration-test-token';
const EXIT_CODE_SECRETS_FOUND = 51;

// Placeholder server URL for tests that need to pass the auth gate but don't call a real server.
// The binary handles unreachable auth URLs gracefully (quick connection-refused, scan proceeds).
const FAKE_SERVER = 'http://localhost:19999';

describe('analyze secrets', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'exits with code 1 when not authenticated',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile('clean.js', CLEAN_CONTENT);

      const result = await harness.run('analyze secrets clean.js');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('❌ Not authenticated.');
      expect(output).toContain('separate terminal');
      expect(output).toContain('Do not paste a token');
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 0 for clean file when binary is installed',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, 'fake-token');
      harness.cwd.writeFile('clean.js', CLEAN_CONTENT);

      const result = await harness.run('analyze secrets clean.js');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No secrets found');
    },
    { timeout: 30000 },
  );

  it(
    'exits with code 51 for file with secrets when binary is installed',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, 'fake-token');
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const result = await harness.run('analyze secrets secrets.js');

      expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      // Binary reports auth failure when credentials point to an unreachable server
      expect(result.stdout + result.stderr).toContain('Authentication was not successful');
      expect(result.stdout + result.stderr).toContain('GitHub Token');
    },
    { timeout: 30000 },
  );

  for (const filename of ['--help', '--input', '-h']) {
    it(
      `scans the clean file operand ${filename} without interpreting it as an option`,
      async () => {
        harness.state().withSecretsBinaryInstalled();
        harness.withAuth(FAKE_SERVER, 'fake-token');
        harness.cwd.writeFile(filename, CLEAN_CONTENT);

        const result = await harness.run(`analyze secrets -- ${filename}`);

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).toContain('No secrets found');
      },
      { timeout: 30000 },
    );

    it(
      `detects secrets beside the file operand ${filename}`,
      async () => {
        harness.state().withSecretsBinaryInstalled();
        harness.withAuth(FAKE_SERVER, 'fake-token');
        harness.cwd.writeFile(filename, CLEAN_CONTENT);
        harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

        const result = await harness.run(`analyze secrets -- secrets.js ${filename}`);

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expect(result.stdout + result.stderr).toContain('GitHub Token');
      },
      { timeout: 30000 },
    );

    it(
      `detects secrets inside the file operand ${filename}`,
      async () => {
        harness.state().withSecretsBinaryInstalled();
        harness.withAuth(FAKE_SERVER, 'fake-token');
        harness.cwd.writeFile(filename, `const token = "${GITHUB_TEST_TOKEN}";`);

        const result = await harness.run(`analyze secrets -- ${filename}`);

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expect(result.stdout + result.stderr).toContain('GitHub Token');
      },
      { timeout: 30000 },
    );
  }

  it(
    'exits with code 0 for clean content via --stdin when binary is installed',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, 'fake-token');

      const result = await harness.runWithStdin('analyze secrets --stdin', CLEAN_CONTENT);

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No secrets found');
    },
    { timeout: 30000 },
  );

  it(
    'exits with code 51 for content with secrets via --stdin when binary is installed',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, 'fake-token');

      const result = await harness.runWithStdin(
        'analyze secrets --stdin',
        `const token = "${GITHUB_TEST_TOKEN}";`,
      );

      expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      // Binary reports auth failure when credentials point to an unreachable server
      expect(result.stdout + result.stderr).toContain('Authentication was not successful');
      expect(result.stdout + result.stderr).toContain('GitHub Token');
    },
    { timeout: 30000 },
  );

  it(
    'auto-installs sonar-secrets and scans when binary is absent',
    async () => {
      await harness.newFakeBinariesServer().start();
      harness.withAuth(FAKE_SERVER, 'fake-token');
      harness.cwd.writeFile('clean.js', CLEAN_CONTENT);

      const result = await harness.run('analyze secrets clean.js');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain('No secrets found');
      expect(harness.cliHome.file('bin', buildLocalBinaryName(detectPlatform())).exists()).toBe(
        true,
      );
      const state = harness.stateJsonFile.asJson() as {
        dependencies: { installed: Array<{ id: string; version: string }> };
      };
      const recorded = state.dependencies.installed.find((d) => d.id === 'sonar-secrets');
      expect(recorded).toBeDefined();
      expect(recorded?.version).toBeDefined();
    },
    { timeout: 30000 },
  );

  it(
    'aborts when sonar-secrets download fails',
    async () => {
      await harness.newFakeBinariesServer().noArtifacts().start();
      harness.withAuth(FAKE_SERVER, 'fake-token');
      harness.cwd.writeFile('clean.js', CLEAN_CONTENT);

      const result = await harness.run('analyze secrets clean.js');

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('Download failed: 404');
      expect(result.stderr).toContain('Check network access and proxy settings');
      expect(harness.cliHome.file('bin', 'sonar-secrets').exists()).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'shows a network hint when the binaries host is unreachable',
    async () => {
      harness.withAuth(FAKE_SERVER, 'fake-token');
      harness.cwd.writeFile('clean.js', CLEAN_CONTENT);

      const result = await harness.run('analyze secrets clean.js', {
        extraEnv: { SONARQUBE_CLI_BINARIES_URL: 'http://127.0.0.1:1' },
      });

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('Download failed');
      expect(result.stderr).toContain('Check network access and proxy settings');
      expect(harness.cliHome.file('bin', 'sonar-secrets').exists()).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'shows a network hint when the connection drops while the binary is downloading',
    async () => {
      await harness.newFakeBinariesServer().truncatedBodies().start();
      harness.withAuth(FAKE_SERVER, 'fake-token');
      harness.cwd.writeFile('clean.js', CLEAN_CONTENT);

      const result = await harness.run('analyze secrets clean.js');

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('Download failed');
      expect(result.stderr).toContain('Check network access and proxy settings');
      expect(harness.cliHome.file('bin', 'sonar-secrets').exists()).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'exits with code 2 when neither paths nor --stdin is provided',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, 'fake-token');

      const result = await harness.run('analyze secrets');

      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).toContain(
        'Either provide file/directory paths or --stdin',
      );
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 2 for non-existent file path',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, 'fake-token');

      const result = await harness.run('analyze secrets /nonexistent/path/file.txt');

      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).toContain('Path not found');
    },
    { timeout: 15000 },
  );

  it(
    'forwards auth to binary when SONARQUBE_CLI_TOKEN + SONARQUBE_CLI_SERVER are set',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();

      // Use a file with secrets so the binary outputs exit 51 and CLI forwards binary stderr.
      // With valid auth the binary must NOT report "Authentication was not successful".
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const result = await harness.run('analyze secrets secrets.js', {
        extraEnv: {
          SONARQUBE_CLI_TOKEN: VALID_TOKEN,
          SONARQUBE_CLI_SERVER: server.baseUrl(),
          SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true',
        },
      });

      expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      expect(result.stdout + result.stderr).not.toContain('Authentication was not successful');
      expect(result.stdout + result.stderr).toContain('GitHub Token');
    },
    { timeout: 30000 },
  );

  it(
    'exits with code 2 when both paths and --stdin are provided',
    async () => {
      harness.withAuth(FAKE_SERVER, 'fake-token');

      const result = await harness.run('analyze secrets somefile.js --stdin');

      expect(result.exitCode).toBe(2);
      expect(result.stdout + result.stderr).toContain('Cannot use both paths and --stdin');
    },
    { timeout: 15000 },
  );

  it(
    'forwards auth from active connection and keychain to binary',
    async () => {
      const server = await harness.newFakeServer().withAuthToken(VALID_TOKEN).start();

      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(server.baseUrl(), VALID_TOKEN);

      // Use a file with secrets so the binary outputs exit 51 and CLI forwards binary stderr.
      // With valid auth the binary must NOT report "Authentication was not successful".
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const result = await harness.run('analyze secrets secrets.js', {
        extraEnv: { SONAR_SECRETS_ALLOW_UNSECURE_HTTP: 'true' },
      });

      expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      expect(result.stdout + result.stderr).not.toContain('Authentication was not successful');
      expect(result.stdout + result.stderr).toContain('GitHub Token');
    },
    { timeout: 30000 },
  );

  it(
    'writes a single CliAnalysisCompleted with populated details to telemetry-events.ndjson from a real scan',
    async () => {
      harness.state().withSecretsBinaryInstalled().withTelemetryEnabled();
      harness.withAuth(FAKE_SERVER, 'fake-token');
      // Do NOT enable flush mode: TELEMETRY_FLUSH_MODE_ENV no-ops commitTelemetryFacts(),
      // so CliAnalysisCompleted never lands in telemetry-events.ndjson. Egress is already off.
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const result = await harness.run('analyze secrets secrets.js');
      expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      const events = readAnalysisEvents(harness.sonarUserHome.path);

      // Exactly one completed event, carrying the details blob when findings are present.
      expect(events).toHaveLength(1);
      const [completed] = events;
      expect(completed.event_payload.analyzer).toBe('sonar-secrets');
      expect(completed.event_payload.caller_command).toBe('analyze secrets');
      expect(completed.event_payload.failures_count).toBe(0);
      expect(completed.event_payload.exit_code).toBe(EXIT_CODE_SECRETS_FOUND);
      expect(completed.event_payload.findings_count).toBeGreaterThanOrEqual(1);

      const details = JSON.parse(completed.event_payload.details) as {
        counts_by_rule: Record<string, number>;
        files_with_findings_count: number;
        source: string;
      };
      expect(Object.keys(details.counts_by_rule).length).toBeGreaterThanOrEqual(1);
      expect(details.source).toBe('files');
    },
    { timeout: 30000 },
  );

  it(
    'records exactly one stats event per scan, with details and rule messages',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, 'fake-token');
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const result = await harness.run('analyze secrets secrets.js');
      expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      const events = readStatsEvents(harness.sonarUserHome.path);
      expect(events).toHaveLength(1);
      const [event] = events;
      expect(event.caller_command).toBe('analyze secrets');
      expect(event.run_trigger).toBe('manual');
      expect(event.parsedDetails.analyzer).toBe('sonar-secrets');
      expect(event.parsedDetails.findingsCount).toBeGreaterThanOrEqual(1);
      expect(event.parsedDetails.ruleCounts).toBeDefined();

      const ruleDescriptions = readStatsRuleDescriptions(harness.sonarUserHome.path);
      expect(ruleDescriptions.length).toBeGreaterThanOrEqual(1);

      const globalAggregate = readStatsAggregate(harness.sonarUserHome.path, 'global', '');
      expect(globalAggregate?.runs).toBe(1);
      expect(globalAggregate?.findings).toBe(event.parsedDetails.findingsCount);
      const analyzerAggregate = readStatsAggregate(
        harness.sonarUserHome.path,
        'analyzer',
        'sonar-secrets',
      );
      expect(analyzerAggregate?.runs).toBe(1);
    },
    { timeout: 30000 },
  );

  it(
    'records no stats event when local stats collection is disabled',
    async () => {
      harness.state().withSecretsBinaryInstalled().withStatsDisabled();
      harness.withAuth(FAKE_SERVER, 'fake-token');
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const result = await harness.run('analyze secrets secrets.js');
      expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      expect(readStatsEvents(harness.sonarUserHome.path)).toHaveLength(0);
      expect(readStatsRuleDescriptions(harness.sonarUserHome.path)).toHaveLength(0);
      expect(readStatsAggregate(harness.sonarUserHome.path, 'global', '')).toBeNull();
    },
    { timeout: 30000 },
  );

  it(
    'dedupes findings against the stats ledger on a re-scan of the same unchanged file',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, 'fake-token');
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const first = await harness.run('analyze secrets secrets.js');
      expect(first.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      const second = await harness.run('analyze secrets secrets.js');
      // The CLI still reports the same finding on stdout/exit code every run —
      // only the local stats count is deduped.
      expect(second.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      const events = readStatsEvents(harness.sonarUserHome.path);
      expect(events).toHaveLength(2);
      const [firstEvent, secondEvent] = events;
      expect(firstEvent.parsedDetails.findingsCount).toBeGreaterThanOrEqual(1);
      expect(secondEvent.parsedDetails.findingsCount).toBe(0);
      expect(secondEvent.parsedDetails.ruleCounts).toBeUndefined();
    },
    { timeout: 30000 },
  );

  describe('scan settings', () => {
    const SECRET_CONTENT = `const token = "${GITHUB_TEST_TOKEN}";`;
    const PLACEHOLDER_SECRET_CONTENT = `const token = "${PLACEHOLDER_GITHUB_TOKEN}";`;
    const GIT_NULL_OID = '0000000000000000000000000000000000000000';

    function storeConfig(lines: string[]): void {
      harness.cliHome.writeFile('cli-config.properties', `${lines.join('\n')}\n`);
    }

    function logFileText(): string {
      const logFile = harness.cliHome.file('logs', 'sonarqube-cli.log');
      return logFile.exists() ? logFile.asText() : '';
    }

    function outputWithoutTimings(result: { stdout: string; stderr: string }): string {
      return (result.stdout + result.stderr).replaceAll(/\d+ms/g, '<duration>');
    }

    beforeEach(() => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, 'fake-token');
    });

    it(
      'skips every path given with a repeated --exclude',
      async () => {
        harness.cwd.writeFile('src/app.js', CLEAN_CONTENT);
        harness.cwd.writeFile('generated/keys.js', SECRET_CONTENT);
        harness.cwd.writeFile('-fixtures/keys.js', SECRET_CONTENT);
        expect((await harness.run('analyze secrets .')).exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

        const result = await harness.run(
          'analyze secrets . --exclude generated --exclude=-fixtures',
        );

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).toContain('No secrets found');
      },
      { timeout: 30000 },
    );

    it(
      'skips a path listed in the secrets.exclude config key',
      async () => {
        harness.cwd.writeFile('src/app.js', CLEAN_CONTENT);
        harness.cwd.writeFile('generated/keys.js', SECRET_CONTENT);
        harness.cwd.writeFile('vendor/lib.js', SECRET_CONTENT);
        expect((await harness.run('analyze secrets .')).exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expect((await harness.run('config set secrets.exclude generated,vendor')).exitCode).toBe(0);

        const result = await harness.run('analyze secrets .');

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).toContain('No secrets found');
      },
      { timeout: 30000 },
    );

    it(
      'uses --exclude instead of the secrets.exclude config key, not in addition to it',
      async () => {
        harness.cwd.writeFile('generated/keys.js', SECRET_CONTENT);
        harness.cwd.writeFile('vendor/lib.js', SECRET_CONTENT);
        expect((await harness.run('config set secrets.exclude generated')).exitCode).toBe(0);

        const result = await harness.run('analyze secrets . --exclude vendor');

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        const output = result.stdout + result.stderr;
        expect(output).toContain('generated/keys.js');
        expect(output).not.toContain('vendor/lib.js');
      },
      { timeout: 30000 },
    );

    it(
      'skips a file larger than secrets.maxFileSize',
      async () => {
        harness.cwd.writeFile('secrets.js', SECRET_CONTENT);
        expect((await harness.run('config set secrets.maxFileSize 16')).exitCode).toBe(0);

        const result = await harness.run('analyze secrets secrets.js');

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).toContain('No secrets found');
      },
      { timeout: 30000 },
    );

    it(
      'scans detected test files, and blocks on their findings, when secrets.disableTestFileDetection is set',
      async () => {
        harness.cwd.writeFile('tests/fixture.js', SECRET_CONTENT);

        // Scanning `.`, not `tests`: sonar-secrets matches test directories relative to the scan root.
        const skipped = await harness.run('analyze secrets .');
        expect(skipped.exitCode).toBe(0);

        expect(
          (await harness.run('config set secrets.disableTestFileDetection true')).exitCode,
        ).toBe(0);
        const scanned = await harness.run('analyze secrets .');

        expect(scanned.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expect(scanned.stdout + scanned.stderr).toContain('GitHub Token');
      },
      { timeout: 30000 },
    );

    it(
      'resolves a relative secrets.exclude entry against the repository root from a subdirectory',
      async () => {
        initGitRepo(harness.cwd.path);
        harness.cwd.writeFile('vendor/root-keys.js', SECRET_CONTENT);
        harness.cwd.writeFile('packages/api/vendor/api-keys.js', SECRET_CONTENT);
        expect((await harness.run('config set secrets.exclude vendor')).exitCode).toBe(0);

        const result = await harness.run('analyze secrets ../..', {
          cwd: harness.cwd.dir('packages', 'api').path,
        });

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        const output = result.stdout + result.stderr;
        expect(output).toContain('api-keys.js');
        expect(output).not.toContain('root-keys.js');
      },
      { timeout: 30000 },
    );

    it(
      'skips an absolute secrets.exclude entry given through a symlink',
      async () => {
        harness.cwd.writeFile('src/app.js', CLEAN_CONTENT);
        harness.cwd.writeFile('vendor/lib.js', SECRET_CONTENT);
        const linkedCwd = join(harness.userHome.path, 'linked-cwd');
        mkdirSync(harness.userHome.path, { recursive: true });
        symlinkSync(harness.cwd.path, linkedCwd, 'junction');
        expect(
          (await harness.run(`config set secrets.exclude ${join(linkedCwd, 'vendor')}`)).exitCode,
        ).toBe(0);

        const result = await harness.run('analyze secrets .');

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).toContain('No secrets found');
      },
      { timeout: 30000 },
    );

    it(
      'skips an absolute --exclude path given through a symlink',
      async () => {
        harness.cwd.writeFile('src/app.js', CLEAN_CONTENT);
        harness.cwd.writeFile('vendor/lib.js', SECRET_CONTENT);
        const linkedCwd = join(harness.userHome.path, 'linked-cwd');
        mkdirSync(harness.userHome.path, { recursive: true });
        symlinkSync(harness.cwd.path, linkedCwd, 'junction');

        const result = await harness.run(
          `analyze secrets . --exclude ${join(linkedCwd, 'vendor')}`,
        );

        expect(result.exitCode).toBe(0);
        expect(result.stdout + result.stderr).toContain('No secrets found');
      },
      { timeout: 30000 },
    );

    it(
      'passes the largest accepted secrets.maxFileSize on to sonar-secrets',
      async () => {
        harness.cwd.writeFile('secrets.js', SECRET_CONTENT);
        expect((await harness.run('config set secrets.maxFileSize 999999999999999')).exitCode).toBe(
          0,
        );

        const result = await harness.run('analyze secrets secrets.js');

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expect(result.stdout + result.stderr).toContain('GitHub Token');
      },
      { timeout: 30000 },
    );

    it(
      'keeps the default size limit, logging why, for a hand-edited secrets.maxFileSize it cannot pass on',
      async () => {
        // Number('1000000000000000000000') prints as '1e+21', which sonar-secrets would reject on every scan.
        storeConfig(['log.level=DEBUG', 'secrets.maxFileSize=1000000000000000000000']);
        harness.cwd.writeFile('secrets.js', SECRET_CONTENT);

        const result = await harness.run('analyze secrets secrets.js');

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expect(logFileText()).toContain(
          "Ignoring stored config 'secrets.maxFileSize': '1000000000000000000000' is invalid. Expected a non-negative integer of at most 15 digits.",
        );
      },
      { timeout: 30000 },
    );

    it(
      'treats a hand-edited boolean secrets key that is not true or false as false, logging why',
      async () => {
        storeConfig(['log.level=DEBUG', 'secrets.disableTestFileDetection=TRUE']);
        harness.cwd.writeFile('tests/fixture.js', SECRET_CONTENT);

        const result = await harness.run('analyze secrets .');

        expect(result.exitCode).toBe(0);
        expect(logFileText()).toContain(
          "Ignoring stored config 'secrets.disableTestFileDetection': 'TRUE' is invalid. Allowed values: true, false.",
        );
      },
      { timeout: 30000 },
    );

    it(
      'reports placeholder tokens when secrets.demoMode is set',
      async () => {
        harness.cwd.writeFile('placeholder.js', PLACEHOLDER_SECRET_CONTENT);
        expect((await harness.run('analyze secrets placeholder.js')).exitCode).toBe(0);
        expect((await harness.run('config set secrets.demoMode true')).exitCode).toBe(0);

        const result = await harness.run('analyze secrets placeholder.js');

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expect(result.stdout + result.stderr).toContain('GitHub Token');
      },
      { timeout: 30000 },
    );

    it(
      'applies secrets.maxFileSize to the files a git push sends',
      async () => {
        initGitRepo(harness.cwd.path);
        const sha = commitFile(harness.cwd.path, 'secrets.js', SECRET_CONTENT);
        const pushedRefs = `refs/heads/main ${sha} refs/heads/main ${GIT_NULL_OID}\n`;
        expect((await harness.runWithStdin('hook git-pre-push', pushedRefs)).exitCode).toBe(1);
        expect((await harness.run('config set secrets.maxFileSize 16')).exitCode).toBe(0);

        const result = await harness.runWithStdin('hook git-pre-push', pushedRefs);

        expect(result.exitCode).toBe(0);
      },
      { timeout: 30000 },
    );

    it(
      'applies the secrets filter keys to a scanned agent prompt',
      async () => {
        const prompt = JSON.stringify({ prompt: `my token is ${PLACEHOLDER_GITHUB_TOKEN}` });
        const filtered = await harness.runWithStdin('hook claude-prompt-submit', prompt);
        expect(filtered.exitCode).toBe(0);
        expect(filtered.stdout).not.toContain('"block"');
        expect((await harness.run('config set secrets.disableEntropyFilter true')).exitCode).toBe(
          0,
        );
        expect(
          (await harness.run('config set secrets.disableKnownFakeSecretFilter true')).exitCode,
        ).toBe(0);

        const result = await harness.runWithStdin('hook claude-prompt-submit', prompt);

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('"block"');
      },
      { timeout: 30000 },
    );

    it(
      'prints the same masked report for a path scan with --dangerous-show-secrets as without it',
      async () => {
        harness.cwd.writeFile('secrets.js', SECRET_CONTENT);
        const withoutOption = await harness.run('analyze secrets secrets.js');

        const result = await harness.run('analyze secrets secrets.js --dangerous-show-secrets');

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expect(outputWithoutTimings(result)).toBe(outputWithoutTimings(withoutOption));
        expect(result.stdout + result.stderr).not.toContain(GITHUB_TEST_TOKEN);
      },
      { timeout: 30000 },
    );

    it(
      'prints the same masked report for a stdin scan with --dangerous-show-secrets as without it',
      async () => {
        const withoutOption = await harness.runWithStdin('analyze secrets --stdin', SECRET_CONTENT);

        const result = await harness.runWithStdin(
          'analyze secrets --stdin --dangerous-show-secrets',
          SECRET_CONTENT,
        );

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expect(outputWithoutTimings(result)).toBe(outputWithoutTimings(withoutOption));
        expect(result.stdout + result.stderr).not.toContain(GITHUB_TEST_TOKEN);
      },
      { timeout: 30000 },
    );

    it(
      'prints the same report with --show-skipped-files as without it',
      async () => {
        harness.cwd.writeFile('src/app.js', SECRET_CONTENT);
        harness.cwd.writeFile('tests/fixture.js', SECRET_CONTENT);
        const withoutOption = await harness.run('analyze secrets .');

        const result = await harness.run('analyze secrets . --show-skipped-files');

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expect(outputWithoutTimings(result)).toBe(outputWithoutTimings(withoutOption));
        expect(result.stdout + result.stderr).not.toContain('tests/fixture.js');
      },
      { timeout: 30000 },
    );

    it(
      'exits with code 2 when --show-skipped-files is combined with --stdin',
      async () => {
        const result = await harness.runWithStdin(
          'analyze secrets --stdin --show-skipped-files',
          CLEAN_CONTENT,
        );

        expect(result.exitCode).toBe(2);
        expect(result.stdout + result.stderr).toContain(
          'Cannot use --show-skipped-files with --stdin',
        );
      },
      { timeout: 15000 },
    );

    it(
      'exits with code 2 when --exclude is combined with --stdin',
      async () => {
        const result = await harness.runWithStdin(
          'analyze secrets --stdin --exclude vendor',
          CLEAN_CONTENT,
        );

        expect(result.exitCode).toBe(2);
        expect(result.stdout + result.stderr).toContain('Cannot use --exclude with --stdin');
      },
      { timeout: 15000 },
    );
  });

  describe('failed scan output', () => {
    const SCAN_ERROR_EXIT_CODE = 2;
    const RAW_SECRET = `ghp_${'b'.repeat(36)}`;

    beforeEach(() => {
      harness.withAuth(FAKE_SERVER, 'fake-token');
      harness.cwd.writeFile('app.js', CLEAN_CONTENT);
    });

    it(
      'shows only the parsed errors of a failed scan JSON report, never its raw values',
      async () => {
        harness.state().withSecretsBinaryResponding({
          exitCode: SCAN_ERROR_EXIT_CODE,
          stdout: JSON.stringify({
            issues: [{ ruleKey: 'secrets:S6689', description: 'GitHub Token', secret: RAW_SECRET }],
            errors: [{ message: 'analysis aborted' }],
          }),
        });

        const result = await harness.run('analyze secrets app.js --dangerous-show-secrets');

        expect(result.exitCode).toBe(SCAN_ERROR_EXIT_CODE);
        const output = result.stdout + result.stderr;
        expect(output).not.toContain(RAW_SECRET);
        expect(output).toContain('Scan warning: analysis aborted');
        expect(output).toContain(`Scan error (exit code ${SCAN_ERROR_EXIT_CODE})`);
      },
      { timeout: 30000 },
    );

    it(
      'shows the stdout of a failed scan when it is not JSON',
      async () => {
        harness.state().withSecretsBinaryResponding({
          exitCode: SCAN_ERROR_EXIT_CODE,
          stdout: 'sonar-secrets crashed\n',
        });

        const result = await harness.run('analyze secrets app.js');

        expect(result.exitCode).toBe(SCAN_ERROR_EXIT_CODE);
        expect(result.stdout + result.stderr).toContain('sonar-secrets crashed');
      },
      { timeout: 30000 },
    );
  });

  describe('analyze --format json with a killed scanner', () => {
    it(
      'reports the killed scanner as an error instead of as secrets found',
      async () => {
        initGitRepo(harness.cwd.path);
        harness.withAuth(FAKE_SERVER, 'fake-token');
        harness.cwd.writeFile('app.js', CLEAN_CONTENT);
        harness.state().withSecretsBinaryResponding({ signal: 'SIGKILL' });

        const result = await harness.run('analyze --format json --file app.js');

        expect(result.exitCode).toBe(1);
        const report = JSON.parse(result.stdout) as {
          secrets: { issues: unknown[]; error?: string };
        };
        expect(report.secrets.issues).toEqual([]);
        expect(report.secrets.error).toContain(
          IS_WINDOWS ? 'unexpected code 1' : 'terminated by signal SIGKILL',
        );
      },
      { timeout: 30000 },
    );
  });

  describe('sonar-secrets arguments', () => {
    const PER_RUN_ONLY_FLAGS = ['--dangerous-show-secrets', '--show-skipped-files'];
    const SECRET_CONTENT = `const token = "${GITHUB_TEST_TOKEN}";`;
    const GIT_NULL_OID = '0000000000000000000000000000000000000000';

    function expectNoPerRunOnlyFlags(argvs: string[][]): void {
      expect(argvs.length).toBeGreaterThan(0);
      for (const argv of argvs) {
        for (const flag of PER_RUN_ONLY_FLAGS) {
          expect(argv).not.toContain(flag);
        }
      }
    }

    beforeEach(() => {
      harness.state().withRecordedSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, 'fake-token');
    });

    it(
      'passes --dangerous-show-secrets to sonar-secrets for a path scan given the option',
      async () => {
        harness.cwd.writeFile('secrets.js', SECRET_CONTENT);

        const result = await harness.run('analyze secrets secrets.js --dangerous-show-secrets');

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        const argvs = readSecretsScanArgvs(harness);
        expect(argvs).toHaveLength(1);
        expect(argvs[0]).toContain('--dangerous-show-secrets');
      },
      { timeout: 30000 },
    );

    it(
      'passes --dangerous-show-secrets to sonar-secrets for a stdin scan given the option',
      async () => {
        const result = await harness.runWithStdin(
          'analyze secrets --stdin --dangerous-show-secrets',
          SECRET_CONTENT,
        );

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        const argvs = readSecretsScanArgvs(harness);
        expect(argvs).toHaveLength(1);
        expect(argvs[0]).toContain('--dangerous-show-secrets');
      },
      { timeout: 30000 },
    );

    it(
      'passes --show-skipped-files to sonar-secrets for a path scan given the option',
      async () => {
        harness.cwd.writeFile('tests/fixture.js', SECRET_CONTENT);

        const result = await harness.run('analyze secrets . --show-skipped-files');

        expect(result.exitCode).toBe(0);
        const argvs = readSecretsScanArgvs(harness);
        expect(argvs).toHaveLength(1);
        expect(argvs[0]).toContain('--show-skipped-files');
      },
      { timeout: 30000 },
    );

    it(
      'passes no per-run option to sonar-secrets for an analyze secrets run without them',
      async () => {
        harness.cwd.writeFile('secrets.js', SECRET_CONTENT);

        await harness.run('analyze secrets secrets.js');
        await harness.runWithStdin('analyze secrets --stdin', SECRET_CONTENT);

        const argvs = readSecretsScanArgvs(harness);
        expect(argvs).toHaveLength(2);
        expectNoPerRunOnlyFlags(argvs);
      },
      { timeout: 30000 },
    );

    it(
      'passes no per-run option to sonar-secrets from the git pre-commit hook',
      async () => {
        initGitRepo(harness.cwd.path);
        stageFile(harness.cwd.path, 'secret.js', SECRET_CONTENT);

        const result = await harness.run('hook git-pre-commit');

        expect(result.exitCode).toBe(1);
        expectNoPerRunOnlyFlags(readSecretsScanArgvs(harness));
      },
      { timeout: 30000 },
    );

    it(
      'passes no per-run option to sonar-secrets from the git pre-push hook',
      async () => {
        initGitRepo(harness.cwd.path);
        const sha = commitFile(harness.cwd.path, 'secret.js', SECRET_CONTENT);

        const result = await harness.runWithStdin(
          'hook git-pre-push',
          `refs/heads/main ${sha} refs/heads/main ${GIT_NULL_OID}\n`,
        );

        expect(result.exitCode).toBe(1);
        expectNoPerRunOnlyFlags(readSecretsScanArgvs(harness));
      },
      { timeout: 30000 },
    );

    it(
      'passes no per-run option to sonar-secrets from an agent file-read hook',
      async () => {
        harness.cwd.writeFile('secret.js', SECRET_CONTENT);
        const payload = JSON.stringify({
          tool_name: 'Read',
          tool_input: { file_path: join(harness.cwd.path, 'secret.js') },
        });

        const result = await harness.runWithStdin('hook claude-pre-tool-use', payload);

        expect(result.stdout).toContain('"deny"');
        expectNoPerRunOnlyFlags(readSecretsScanArgvs(harness));
      },
      { timeout: 30000 },
    );

    it(
      'passes no per-run option to sonar-secrets from an agent prompt hook',
      async () => {
        const result = await harness.runWithStdin(
          'hook claude-prompt-submit',
          JSON.stringify({ prompt: `my token is ${GITHUB_TEST_TOKEN}` }),
        );

        expect(result.stdout).toContain('"block"');
        expectNoPerRunOnlyFlags(readSecretsScanArgvs(harness));
      },
      { timeout: 30000 },
    );

    it(
      'passes no per-run option to sonar-secrets from a bare analyze run',
      async () => {
        initGitRepo(harness.cwd.path);
        commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
        harness.cwd.writeFile('secret.js', SECRET_CONTENT);

        const result = await harness.run('analyze');

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expectNoPerRunOnlyFlags(readSecretsScanArgvs(harness));
      },
      { timeout: 30000 },
    );

    it(
      'passes no per-run option to sonar-secrets from the git pre-push hook given files',
      async () => {
        harness.cwd.writeFile('secret.js', SECRET_CONTENT);

        const result = await harness.run('hook git-pre-push secret.js');

        expect(result.exitCode).toBe(1);
        expectNoPerRunOnlyFlags(readSecretsScanArgvs(harness));
      },
      { timeout: 30000 },
    );

    it(
      'passes no per-run option to sonar-secrets from a bare analyze run given files',
      async () => {
        initGitRepo(harness.cwd.path);
        harness.cwd.writeFile('secret.js', SECRET_CONTENT);

        const result = await harness.run('analyze --file secret.js');

        expect(result.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
        expectNoPerRunOnlyFlags(readSecretsScanArgvs(harness));
      },
      { timeout: 30000 },
    );

    it(
      'passes no per-run option to sonar-secrets from a bare analyze run with a JSON report',
      async () => {
        initGitRepo(harness.cwd.path);
        commitFile(harness.cwd.path, '.gitignore', '.claude/\n');
        harness.cwd.writeFile('secret.js', SECRET_CONTENT);

        const result = await harness.run('analyze --format json');

        expect(result.stdout).toContain('"secrets"');
        expectNoPerRunOnlyFlags(readSecretsScanArgvs(harness));
      },
      { timeout: 30000 },
    );

    it(
      'passes no per-run option to sonar-secrets from the dependency-risks manifest check',
      async () => {
        const server = await harness
          .newFakeServer()
          .withAuthToken(VALID_TOKEN)
          .withScaEnabled(true)
          .withProject('demo')
          .withProjectSettings('demo', [])
          .start();
        harness.state().withScaScannerStubDiscovering(['package.json']);
        harness.withAuth(server.baseUrl(), VALID_TOKEN, 'my-org');
        harness.cwd.writeFile(
          'package.json',
          `{ "name": "demo", "token": "${GITHUB_TEST_TOKEN}" }`,
        );

        const result = await harness.run('analyze dependency-risks --project demo');

        expect(result.exitCode).toBe(1);
        expect(result.stdout + result.stderr).toContain(
          'Secrets detected in dependency manifest files',
        );
        expect(readScaScannerInvocations(harness)[0]?.argv[0]).toBe('discover-manifests');
        expectNoPerRunOnlyFlags(readSecretsScanArgvs(harness));
      },
      { timeout: 30000 },
    );

    it(
      'keeps the per-run options out of the help until the CLI displays what they return',
      async () => {
        const result = await harness.run('analyze secrets --help');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('--exclude');
        expect(result.stdout).not.toContain('--dangerous-show-secrets');
        expect(result.stdout).not.toContain('--show-skipped-files');
      },
      { timeout: 15000 },
    );
  });

  it(
    'reports an unknown subcommand with a "Did you mean?" suggestion',
    async () => {
      const result = await harness.run('analyze secret');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain("error: unknown command 'secret'");
      expect(output).toContain('(Did you mean secrets?)');
    },
    { timeout: 15000 },
  );
});
