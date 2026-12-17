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

const SECRETS = [
  `ghp_${'a'.repeat(36)}`,
  `sqp_${'0'.repeat(40)}`,
  `AKIA${'A'.repeat(16)}`,
  `sk-ant-${'b'.repeat(20)}`,
  `sk_live_${'c'.repeat(20)}`,
];

const OTHER_SECRETS = [
  `github_pat_${'f'.repeat(30)}`,
  `eyJ${'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}`,
  `cmVmdGtu${'d'.repeat(50)}`,
  `Bearer ${'e'.repeat(30)}`,
];

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

describe('reduceTrial()', () => {
  let trialDir: string;

  beforeEach(() => {
    trialDir = join(mkdtempSync(join(tmpdir(), 'harbor-reduce-')), 'onboard__abc123');
    writeJson(join(trialDir, 'result.json'), {
      task_name: 'org/onboard-new-project-read-only--onboard',
      agent_info: { name: 'claude-code', model_info: { name: 'claude-sonnet-5-5' } },
      exception_info: null,
      verifier_result: { rewards: { reward: 1, init_ran: 1 } },
      agent_execution: {
        started_at: '2026-12-04T10:00:00Z',
        finished_at: '2026-12-04T10:00:30Z',
      },
    });
    writeJson(join(trialDir, 'agent', 'trajectory.json'), {
      steps: [
        {
          source: 'agent',
          message: `The token is ${SECRETS[0]}`,
          tool_calls: [
            {
              tool_call_id: 'call-1',
              function_name: 'Bash',
              arguments: { command: `export KEY=${SECRETS[3]} && echo ${SECRETS[4]}` },
            },
          ],
          observation: {
            results: [{ source_call_id: 'call-1', content: `${SECRETS[1]} and ${SECRETS[2]}` }],
          },
        },
      ],
      final_metrics: {
        total_prompt_tokens: 100,
        total_completion_tokens: 20,
        total_cached_tokens: 40,
        total_cost_usd: 0.5,
        total_steps: 1,
      },
    });
  });

  afterEach(() => {
    rmSync(join(trialDir, '..'), { recursive: true, force: true });
  });

  it('removes every known secret form from the messages, the arguments and the outputs', () => {
    const serialized = JSON.stringify(reduceTrial(trialDir, 'linux'));

    for (const secret of SECRETS) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain('[redacted]');
  });

  it('keeps the verdict, the checks and the numbers the report needs', () => {
    const { summary, detail, metrics } = reduceTrial(trialDir, 'linux');

    expect(summary).toMatchObject({
      id: 'onboard__abc123',
      os: 'linux',
      task: 'onboard-new-project-read-only--onboard',
      status: 'PASS',
      agentSeconds: 30,
      stepCount: 1,
      tokens: 80,
    });
    expect(detail.checks).toEqual([{ name: 'init_ran', passed: true }]);
    expect(metrics).toEqual({
      promptTokens: 100,
      completionTokens: 20,
      cachedTokens: 40,
      costUsd: 0.5,
      pluginLoaded: true,
    });
  });

  it('removes a fine-grained GitHub token, a JWT, an Artifactory reference token and a Bearer value', () => {
    writeJson(join(trialDir, 'agent', 'trajectory.json'), {
      steps: [{ source: 'agent', message: OTHER_SECRETS.join(' ') }],
    });

    const serialized = JSON.stringify(reduceTrial(trialDir, 'linux'));

    for (const secret of OTHER_SECRETS) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).not.toContain('Bearer ee');
  });

  it('removes a token that the 2000 character limit would cut in two', () => {
    const token = `sqp_${'0'.repeat(40)}`;
    writeJson(join(trialDir, 'agent', 'trajectory.json'), {
      steps: [
        {
          source: 'agent',
          message: 'working',
          tool_calls: [{ tool_call_id: 'call-1', function_name: 'Bash' }],
          observation: {
            results: [{ source_call_id: 'call-1', content: `${'x'.repeat(1960)}${token}` }],
          },
        },
      ],
    });

    const { detail } = reduceTrial(trialDir, 'linux');

    expect(detail.steps[0].calls[0].output).not.toContain('sqp_');
    expect(detail.steps[0].calls[0].output).toContain('[redacted]');
  });

  it('records a trial that Harbor stopped before it wrote a verdict as an error', () => {
    rmSync(join(trialDir, 'result.json'));
    writeJson(join(trialDir, 'config.json'), {
      agent: { name: 'claude-code', model_name: 'anthropic/claude-sonnet-5-5' },
    });

    const { summary, detail } = reduceTrial(trialDir, 'linux');

    expect(summary).toMatchObject({ status: 'ERROR', task: 'onboard', model: 'claude-sonnet-5-5' });
    expect(detail.steps).toEqual([]);
    expect(detail.error).toContain('no verdict');
  });
});
