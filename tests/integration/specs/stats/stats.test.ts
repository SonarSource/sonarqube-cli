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

import type { PopulatedStatsViewModel, StatsMetricRow } from '@/commands/stats/view-model.ts';
import { ALPHA_ENV_VAR } from '@/core/commands/stage.ts';
import { ENV_DO_NOT_TRACK } from '@/core/config-constants.ts';

import { backdateStatsEvents, insertAnalyzerStatsEvent } from '../../../_common/stats-helpers';
import { TestHarness } from '../../harness';
import { initGitRepo, stageFile } from '../hook/git-test-helpers';

const DAY_MS = 86_400_000;

// Hardcoded test token — intentional fixture for secret detection, not a real credential
// sonar-ignore-next-line S6769
const GITHUB_TEST_TOKEN = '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';
const VALID_TOKEN = 'fake-token';
const FAKE_SERVER = 'http://localhost:19999';
const EXIT_CODE_SECRETS_FOUND = 51;

const STATS_JSON_KEYS = [
  'analyzers',
  'agents',
  'callerCommands',
  'entitlement',
  'firstSeenMs',
  'hasHistory',
  'metrics',
  'stopped',
  'topRules',
  'triggers',
  'window',
] as const satisfies readonly (keyof PopulatedStatsViewModel)[];

function parseStatsJson(stdout: string): PopulatedStatsViewModel {
  return JSON.parse(stdout) as PopulatedStatsViewModel;
}

function runsMetric(json: PopulatedStatsViewModel): StatsMetricRow | undefined {
  return json.metrics.find((row) => row.metric === 'runs');
}

describe('sonar stats', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.withExtraEnv({ [ALPHA_ENV_VAR]: 'true' });
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'shows the day-0 empty state when nothing has been recorded, without requiring auth',
    async () => {
      const result = await harness.run('stats');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('nothing recorded yet');
      expect(result.stdout).toContain('sonar integrate');
    },
    { timeout: 15000 },
  );

  it(
    '--json reports no history without requiring entitlement lookup',
    async () => {
      const result = await harness.run('stats --json');

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ hasHistory: false });
    },
    { timeout: 15000 },
  );

  it(
    'shows a manual analyze secrets run in the summary box and, in the full view, the scanner section',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const scan = await harness.run('analyze secrets secrets.js');
      expect(scan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      const result = await harness.run('stats');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('sonar stats · last 30 days');
      expect(result.stdout).toMatch(/Secrets +1 scan +→ +1 unique secret detected/);
      expect(result.stdout).toMatch(/Vortex +no data in the last 30 days/);
      expect(result.stdout).toMatch(/Dependencies +no data in the last 30 days/);
      expect(result.stdout).not.toContain('Analyses run by scanner');

      const full = await harness.run('stats --full');
      expect(full.stdout).toContain('Analyses run by scanner');
    },
    { timeout: 30000 },
  );

  it(
    '--json reflects the recorded run and matches the all-time totals for a fresh ledger',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const scan = await harness.run('analyze secrets secrets.js');
      expect(scan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      const result = await harness.run('stats --json');

      expect(result.exitCode).toBe(0);
      const json = parseStatsJson(result.stdout);
      expect(json.hasHistory).toBe(true);
      expect(runsMetric(json)).toEqual({
        metric: 'runs',
        windowValue: 1,
        allTimeValue: 1,
        daily: expect.any(Array),
      });
      expect(json.analyzers).toEqual({
        totalRuns: 1,
        totalFindings: 1,
        rows: [{ analyzer: 'sonar-secrets', runs: 1, findings: 1 }],
      });
    },
    { timeout: 30000 },
  );

  it(
    '--json exposes exactly the documented top-level fields',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const scan = await harness.run('analyze secrets secrets.js');
      expect(scan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      const result = await harness.run('stats --json');

      expect(result.exitCode).toBe(0);
      const json = parseStatsJson(result.stdout);
      expect(Object.keys(json).sort()).toEqual([...STATS_JSON_KEYS].sort());
    },
    { timeout: 30000 },
  );

  it(
    'does not show the empty state when only the 30d window is empty but all-time history exists',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const scan = await harness.run('analyze secrets secrets.js');
      expect(scan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      backdateStatsEvents(harness.sonarUserHome.path, Date.now() - 31 * DAY_MS);

      const textResult = await harness.run('stats');
      expect(textResult.exitCode).toBe(0);
      expect(textResult.stdout).not.toContain('nothing recorded yet');

      const jsonResult = await harness.run('stats --json');
      expect(jsonResult.exitCode).toBe(0);
      const json = parseStatsJson(jsonResult.stdout);
      expect(json.hasHistory).toBe(true);
      expect(runsMetric(json)).toEqual({
        metric: 'runs',
        windowValue: 0,
        allTimeValue: 1,
        daily: expect.any(Array),
      });
      expect(json.entitlement).not.toBeNull();
    },
    { timeout: 30000 },
  );

  it(
    'keeps the summary box at 30 days when history spans more than 30 days',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const oldScan = await harness.run('analyze secrets secrets.js');
      expect(oldScan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      backdateStatsEvents(harness.sonarUserHome.path, Date.now() - 35 * DAY_MS);

      const recentScan = await harness.run('analyze secrets secrets.js');
      expect(recentScan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      const result = await harness.run('stats');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('sonar stats · last 30 days');
      expect(result.stdout).toMatch(/Secrets +1 scan +→/);
    },
    { timeout: 30000 },
  );

  it(
    'shows the dependency-risks entitlement placeholder when SCA is disabled for the org',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      const server = await harness
        .newFakeServer()
        .withAuthToken(VALID_TOKEN)
        .withScaEnabled(false)
        .start();
      harness.withAuth(server.baseUrl(), VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const scan = await harness.run('analyze secrets secrets.js');
      expect(scan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      const result = await harness.run('stats');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/Dependencies +not enabled for this organization/);

      const jsonResult = await harness.run('stats --json');
      expect(jsonResult.exitCode).toBe(0);
      const json = parseStatsJson(jsonResult.stdout);
      expect(json.entitlement.sca).toBe('not_enabled');
    },
    { timeout: 30000 },
  );

  it(
    'reports not_applicable entitlement when there is history but no active connection',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const scan = await harness.run('analyze secrets secrets.js');
      expect(scan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      harness.clearAuth();

      const result = await harness.run('stats --json');
      expect(result.exitCode).toBe(0);
      const json = parseStatsJson(result.stdout);
      expect(json.entitlement.vortex).toBe('not_applicable');
      expect(json.entitlement.sca).toBe('not_applicable');
    },
    { timeout: 30000 },
  );

  it(
    'renders the blocked total, note and an at-commit bar row when a hook blocks a commit',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      initGitRepo(harness.cwd.path);
      stageFile(harness.cwd.path, 'secret.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const hookResult = await harness.run('hook git-pre-commit');
      expect(hookResult.exitCode).toBe(1);

      const result = await harness.run('stats');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Secrets blocked');
      expect(result.stdout).toContain('at commit');
      expect(result.stdout).toMatch(/Secrets blocked +1 +a block can stop more than one secret/);
      expect(result.stdout).toMatch(/at commit +1 +▓{18}/);
      expect(result.stdout).toMatch(/\d+ .+ token/i);
    },
    { timeout: 30000 },
  );

  it.each([
    { daysAgo: 29, expectedRuns: 1, expectedSecretsRow: /Secrets +1 scan +→/ },
    { daysAgo: 30, expectedRuns: 0, expectedSecretsRow: /Secrets +no data in the last 30 days/ },
  ])(
    'limits text and JSON to 30 UTC days for an event $daysAgo days ago',
    async ({ daysAgo, expectedRuns, expectedSecretsRow }) => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('clean.js', 'const value = 1;');
      const scan = await harness.run('analyze secrets clean.js');
      expect(scan.exitCode).toBe(0);
      const todayStartMs = Math.floor(Date.now() / DAY_MS) * DAY_MS;
      backdateStatsEvents(harness.sonarUserHome.path, todayStartMs - daysAgo * DAY_MS);
      harness.clearAuth();

      const result = await harness.run('stats --json');

      expect(result.exitCode).toBe(0);
      const json = parseStatsJson(result.stdout);
      expect(json.window).toEqual({ since: '30d', days: 30 });
      expect(runsMetric(json)).toEqual({
        metric: 'runs',
        windowValue: expectedRuns,
        allTimeValue: 1,
        daily: expect.any(Array),
      });
      const text = await harness.run('stats');
      expect(text.exitCode).toBe(0);
      expect(text.stdout).toContain('sonar stats · last 30 days');
      expect(text.stdout).toMatch(expectedSecretsRow);
    },
    { timeout: 30000 },
  );

  it.each(['7d', '14d', '30d', 'all', '90d'])(
    'rejects --since %s as an unknown option',
    async (since) => {
      const result = await harness.run(`stats --since ${since}`);

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("unknown option '--since'");
    },
    { timeout: 15000 },
  );

  it('lists --full in help', async () => {
    const result = await harness.run('stats --help');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('--full');
  });

  it(
    'accepts --full and prints no hints in the empty state',
    async () => {
      const result = await harness.run('stats --full');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('nothing recorded yet');
      expect(result.stdout).not.toContain('sonar list issues');
    },
    { timeout: 15000 },
  );

  it(
    'prints the short-view hints for a recorded run and only the list-issues hint with --full',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);
      const scan = await harness.run('analyze secrets secrets.js');
      expect(scan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      const short = await harness.run('stats');
      const full = await harness.run('stats --full');

      expect(short.stdout).toContain('→ See open issues in this project: sonar list issues');
      expect(short.stdout).toContain('→ More detail: sonar stats --full');
      expect(full.stdout).toContain('→ See open issues in this project: sonar list issues');
      expect(full.stdout).not.toContain('More detail');
    },
    { timeout: 30000 },
  );

  it(
    '--json prints the same view-model with and without --full and no hints',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);
      const scan = await harness.run('analyze secrets secrets.js');
      expect(scan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      const plain = await harness.run('stats --json');
      const full = await harness.run('stats --json --full');

      expect(full.exitCode).toBe(0);
      expect(full.stdout).toBe(plain.stdout);
      expect(full.stdout).not.toContain('sonar list issues');
    },
    { timeout: 30000 },
  );

  it(
    'shows all-time runs by source with --full only, and labels a run without an agent "not detected"',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);

      const oldClaudeScan = await harness.run('analyze secrets secrets.js', {
        extraEnv: { CLAUDECODE: '1' },
      });
      expect(oldClaudeScan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      backdateStatsEvents(harness.sonarUserHome.path, Date.now() - 35 * DAY_MS);
      const recentScan = await harness.run('analyze secrets secrets.js');
      expect(recentScan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);

      const short = await harness.run('stats');
      const full = await harness.run('stats --full');
      const json = parseStatsJson((await harness.run('stats --json')).stdout);

      expect(short.stdout).not.toContain('Runs by source');
      expect(short.stdout).toMatch(/Secrets +1 scan +→/);
      expect(full.stdout).toMatch(/Runs by source +2 +runs · all time/);
      expect(full.stdout).toMatch(/claude +[▓░]{18} +50% +1\n/);
      expect(full.stdout).toMatch(/not detected +[▓░]{18} +50% +1\n/);
      expect(json.agents).toMatchObject({
        totalRuns: 2,
        rows: [
          { agent: 'claude', runs: 1, runsSharePercent: 50 },
          { agent: 'unidentified', runs: 1, runsSharePercent: 50 },
        ],
      });
    },
    { timeout: 45000 },
  );

  it(
    'draws the By day chart in --full only, one bar per day over the last 30 days',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);
      const scan = await harness.run('analyze secrets secrets.js');
      expect(scan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      // Midday UTC of whole days ago, so the seeded events stay on their day unless the run crosses midnight.
      const middayMsAgo = (daysAgo: number): number =>
        Math.floor(Date.now() / DAY_MS) * DAY_MS + DAY_MS / 2 - daysAgo * DAY_MS;
      const seed = (analyzer: string, daysAgo: number, findingsCount: number): void =>
        insertAnalyzerStatsEvent(harness.sonarUserHome.path, {
          timestampMs: middayMsAgo(daysAgo),
          analyzer,
          findingsCount,
        });
      seed('sonar-secrets', 3, 3);
      seed('sqaa', 1, 4);
      seed('sqaa', 2, 2);
      seed('sca-scanner-cli', 6, 10);
      seed('sqaa', 40, 99);

      const full = await harness.run('stats --full');
      const short = await harness.run('stats');

      expect(full.exitCode).toBe(0);
      expect(full.stdout).toContain('By day · last 30 days, one bar per day');
      expect(full.stdout).toMatch(new RegExp(`secrets detected {6}▁{26}▇▁▁▃\n`));
      expect(full.stdout).toMatch(new RegExp(`Vortex issues found {3}▁{27}▄▇▁\n`));
      expect(full.stdout).toMatch(new RegExp(`dependency risks {6}▁{23}▇▁{6}\n`));
      expect(short.stdout).not.toContain('By day');
    },
    { timeout: 30000 },
  );

  it(
    'shows all-time totals since the first run in --full only, even when the window is empty',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('secrets.js', `const token = "${GITHUB_TEST_TOKEN}";`);
      const scan = await harness.run('analyze secrets secrets.js');
      expect(scan.exitCode).toBe(EXIT_CODE_SECRETS_FOUND);
      backdateStatsEvents(harness.sonarUserHome.path, Date.now() - 35 * DAY_MS);

      const short = await harness.run('stats');
      const full = await harness.run('stats --full');
      const { firstSeenMs } = parseStatsJson((await harness.run('stats --json')).stdout);
      const firstSeenDate = new Date(firstSeenMs ?? 0).toISOString().slice(0, 10);

      expect(full.exitCode).toBe(0);
      expect(full.stdout).toContain('Secrets        no data in the last 30 days');
      expect(full.stdout).toContain(`Since you installed · ${firstSeenDate}`);
      expect(full.stdout).toMatch(
        / {4}1 secret detected {2}· {2}0 code issues {2}· {2}0 dependency risks\n/,
      );
      expect(short.stdout).not.toContain('Since you installed');
    },
    { timeout: 30000 },
  );

  it(
    'leaves out By day and Since you installed in --full when the only run found nothing',
    async () => {
      harness.state().withSecretsBinaryInstalled();
      harness.withAuth(FAKE_SERVER, VALID_TOKEN);
      harness.cwd.writeFile('clean.js', 'const answer = 42;\n');
      const scan = await harness.run('analyze secrets clean.js');
      expect(scan.exitCode).toBe(0);

      const full = await harness.run('stats --full');

      expect(full.exitCode).toBe(0);
      expect(full.stdout).toMatch(/Secrets +1 scan +→ +0 unique secrets detected/);
      expect(full.stdout).toContain('Analyses run by scanner');
      expect(full.stdout).not.toContain('By day');
      expect(full.stdout).not.toContain('Since you installed');
    },
    { timeout: 30000 },
  );

  it('omits --since from help', async () => {
    const result = await harness.run('stats --help');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('--json');
    expect(result.stdout).not.toContain('--since');
  });

  it(
    'shows a local-only disclaimer when DO_NOT_TRACK is set',
    async () => {
      harness.withExtraEnv({ [ENV_DO_NOT_TRACK]: '1' });

      const result = await harness.run('stats');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain(
        'DO_NOT_TRACK is set, sonar stats is unaffected: this data never leaves your machine.',
      );
    },
    { timeout: 15000 },
  );

  it(
    'omits the DO_NOT_TRACK disclaimer when it is explicitly unset',
    async () => {
      // Test isolation defaults every spawn to DO_NOT_TRACK=1 (isolated-cli-env.ts); explicitly
      // clear it here to exercise the "not set" path this command actually checks.
      harness.withExtraEnv({ [ENV_DO_NOT_TRACK]: '0' });

      const result = await harness.run('stats');

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('DO_NOT_TRACK');
    },
    { timeout: 15000 },
  );

  it(
    'prints the DO_NOT_TRACK disclaimer to stderr, leaving --json output on stdout parseable',
    async () => {
      harness.withExtraEnv({ [ENV_DO_NOT_TRACK]: '1' });

      const result = await harness.run('stats --json');

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('DO_NOT_TRACK');
      expect(result.stdout).not.toContain('DO_NOT_TRACK');
      expect(() => {
        JSON.parse(result.stdout);
      }).not.toThrow();
    },
    { timeout: 15000 },
  );
});
