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

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

const REPORT_DIR = join(import.meta.dir, '..', '..', '..', '..', 'benchmarks', 'harbor', 'report');
const INIT_WITH_PLUGIN = { type: 'system', subtype: 'init', plugins: [{ name: 'sonarqube' }] };
const INIT_WITHOUT_PLUGIN = { type: 'system', subtype: 'init', plugins: [] };

interface TrialFixture {
  name: string;
  reward: number;
  exception?: boolean;
  marker?: { installed: boolean; ref?: string };
  init?: object;
  status: 'PASS' | 'FAIL' | 'ERROR';
}

const CASES: TrialFixture[] = [
  {
    name: 'passes when the plugin was asked for and loaded',
    reward: 1,
    marker: { installed: true, ref: 'v1' },
    init: INIT_WITH_PLUGIN,
    status: 'PASS',
  },
  {
    name: 'is an error when the plugin was asked for but did not load',
    reward: 1,
    marker: { installed: true, ref: 'v1' },
    init: INIT_WITHOUT_PLUGIN,
    status: 'ERROR',
  },
  {
    name: 'passes when the trial runs without the plugin',
    reward: 1,
    marker: { installed: false },
    init: INIT_WITHOUT_PLUGIN,
    status: 'PASS',
  },
  { name: 'passes when the trial has no plugin marker', reward: 1, status: 'PASS' },
  {
    name: 'fails when the verifier gives a reward below 1',
    reward: 0,
    marker: { installed: true, ref: 'v1' },
    init: INIT_WITH_PLUGIN,
    status: 'FAIL',
  },
  {
    name: 'is an error when the trial raised an exception',
    reward: 1,
    exception: true,
    status: 'ERROR',
  },
];

function writeTrial(jobDir: string, fixture: TrialFixture): void {
  const agentDir = join(jobDir, 'trial__abc', 'agent');
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(jobDir, 'trial__abc', 'result.json'),
    JSON.stringify({
      task_name: 'org/task-a',
      agent_info: { name: 'claude-code', model_info: { name: 'model' } },
      exception_info: fixture.exception ? { exception_type: 'AgentTimeoutError' } : null,
      verifier_result: { rewards: { reward: fixture.reward } },
      agent_execution: { started_at: '2026-12-04T10:00:00Z', finished_at: '2026-12-04T10:00:10Z' },
    }),
  );
  if (fixture.marker)
    writeFileSync(join(agentDir, 'sonarqube-agent-plugin.json'), JSON.stringify(fixture.marker));
  if (fixture.init) writeFileSync(join(agentDir, 'claude-code.txt'), JSON.stringify(fixture.init));
}

function runScript(script: string, args: string[]): { stdout: string; exitCode: number } {
  const result = Bun.spawnSync([process.execPath, join(REPORT_DIR, script), ...args]);
  return { stdout: result.stdout.toString(), exitCode: result.exitCode };
}

describe('trial status in run-json.ts and summarize-job.ts', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'harbor-trial-status-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  for (const fixture of CASES) {
    it(fixture.name, () => {
      const runDir = join(workDir, 'run');
      const jobDir = join(runDir, 'job');
      const outDir = join(workDir, 'out');
      writeTrial(jobDir, fixture);

      const runJson = runScript('run-json.ts', [
        '--cli-version',
        '1.0.0',
        '--run-id',
        'test',
        '--date',
        '2026-12-04',
        '--attempts',
        '1',
        '--out',
        outDir,
        runDir,
      ]);
      const summary = runScript('summarize-job.ts', [`label=${jobDir}`]);

      expect(runJson.exitCode).toBe(0);
      const run = JSON.parse(readFileSync(join(outDir, 'run.json'), 'utf8'));
      expect(run.trials[0].status).toBe(fixture.status);
      expect(summary.stdout).toContain(
        fixture.status === 'PASS' ? '1 of 1 trial passed' : '0 of 1 trial passed',
      );
    });
  }
});
