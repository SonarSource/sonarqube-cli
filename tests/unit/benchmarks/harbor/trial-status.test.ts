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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { reduceTrial } from '../../../../benchmarks/harbor/report/reduce-trial.ts';

const INIT_WITH_PLUGIN = { type: 'system', subtype: 'init', plugins: [{ name: 'sonarqube' }] };
const INIT_WITHOUT_PLUGIN = { type: 'system', subtype: 'init', plugins: [] };

interface TrialFixture {
  name: string;
  reward: number;
  exception?: boolean;
  marker?: { installed: boolean; ref?: string; commit?: string };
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

function writeTrial(trialDir: string, fixture: TrialFixture): void {
  const agentDir = join(trialDir, 'agent');
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(trialDir, 'result.json'),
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

describe('reduceTrial() status', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'harbor-trial-status-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  for (const fixture of CASES) {
    it(fixture.name, () => {
      const trialDir = join(workDir, 'trial__abc');
      writeTrial(trialDir, fixture);

      const trial = reduceTrial(trialDir, 'linux');

      expect(trial.summary.status).toBe(fixture.status);
      expect(trial.detail.status).toBe(fixture.status);
    });
  }

  it('labels a plugin variant with its ref and short commit, so a base and a candidate stay apart', () => {
    const trialDir = join(workDir, 'trial__abc');
    writeTrial(trialDir, {
      name: 'candidate',
      reward: 1,
      marker: {
        installed: true,
        ref: 'feature/skill',
        commit: '0123456789abcdef0123456789abcdef01234567',
      },
      init: INIT_WITH_PLUGIN,
      status: 'PASS',
    });

    expect(reduceTrial(trialDir, 'linux').summary.plugin).toBe('with feature/skill (0123456)');
  });

  it('labels a plugin variant with its ref alone when the marker has no commit', () => {
    const trialDir = join(workDir, 'trial__abc');
    writeTrial(trialDir, {
      name: 'release',
      reward: 1,
      marker: { installed: true, ref: '2.7.0' },
      init: INIT_WITH_PLUGIN,
      status: 'PASS',
    });

    expect(reduceTrial(trialDir, 'linux').summary.plugin).toBe('with 2.7.0');
  });
});
