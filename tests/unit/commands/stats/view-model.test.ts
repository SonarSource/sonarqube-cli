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

import { describe, expect, it, mock } from 'bun:test';

import {
  buildPopulatedStatsViewModel,
  buildStatsViewModel,
  type PopulatedStatsViewModel,
} from '@/commands/stats/view-model.ts';
import type { StatsSummary } from '@/core/stats/stats-queries.ts';

const ENTITLED = { vortex: 'enabled', sca: 'enabled' } as const;

const summary: StatsSummary = {
  sinceMs: 0,
  firstSeenMs: Date.UTC(2026, 0, 1),
  totalRuns: 3,
  totalFindings: 6,
  allTime: {
    totalRuns: 1234,
    totalFindings: 5678,
    secretsBlockedTotal: 9,
    dependencyRisksTotal: 10,
  },
  analyzers: [
    { analyzer: 'sonar-secrets', runs: 3, findings: 4 },
    { analyzer: 'sca-scanner-cli', runs: 1, findings: 2 },
  ],
  stopped: [
    { point: 'commit', count: 1 },
    { point: 'push', count: 2 },
  ],
  topSecretTypes: [{ label: 'fixture', count: 3 }],
  agentHitRate: { runsWithFindings: 2, totalRuns: 3 },
  agentBreakdown: [
    { agent: 'unidentified', runs: 2, findings: 3 },
    { agent: 'codex', runs: 1, findings: 2 },
  ],
  callerCommandBreakdown: [{ command: 'analyze secrets', runs: 2 }],
  triggers: [
    { trigger: 'hooks', runs: 2 },
    { trigger: 'manual', runs: 1 },
  ],
  topRules: [
    {
      ruleKey: 'rule',
      count: 2,
      message: 'A long message that must be wrapped into two lines for this fixture',
    },
  ],
  daily: [
    { dayEpoch: 20454, runs: 1, findings: 2 },
    { dayEpoch: 20455, runs: 2, findings: 4 },
  ],
  dailySecretsBlocked: [
    { dayEpoch: 20454, count: 0 },
    { dayEpoch: 20455, count: 1 },
  ],
  dailyDependencyRisks: [
    { dayEpoch: 20454, count: 0 },
    { dayEpoch: 20455, count: 2 },
  ],
};

const NO_OPTIONAL_SECTIONS: Partial<StatsSummary> = {
  analyzers: [],
  stopped: [],
  agentBreakdown: [],
  callerCommandBreakdown: [],
  topRules: [],
  triggers: [],
};

function runsMetric(model: PopulatedStatsViewModel) {
  return model.metrics.find((row) => row.metric === 'runs');
}

describe('buildStatsViewModel', () => {
  it('derives sections, totals and percentages', () => {
    const model = buildPopulatedStatsViewModel(summary, '7d', ENTITLED);

    expect(model.analyzers).toEqual({
      totalRuns: 4,
      totalFindings: 6,
      rows: [
        { analyzer: 'sonar-secrets', runs: 3, findings: 4 },
        { analyzer: 'sca-scanner-cli', runs: 1, findings: 2 },
      ],
    });
    expect(model.stopped).toEqual({
      total: 3,
      entries: [
        { point: 'commit', count: 1 },
        { point: 'push', count: 2 },
      ],
      topSecretTypes: [{ label: 'fixture', count: 3 }],
    });
    expect(model.agents).toEqual({
      total: 5,
      rows: [
        { agent: 'unidentified', runs: 2, findings: 3, sharePercent: 60 },
        { agent: 'codex', runs: 1, findings: 2, sharePercent: 40 },
      ],
      hitRate: { runsWithFindings: 2, totalRuns: 3, hitPercent: 67 },
    });
    expect(model.callerCommands).toEqual({
      total: 2,
      rows: [{ command: 'analyze secrets', runs: 2 }],
    });
    expect(model.triggers).toEqual({
      hooksRuns: 2,
      manualRuns: 1,
      hooksPercent: 67,
      manualPercent: 33,
    });
    expect(model.topRules).toEqual(summary.topRules);
  });

  it('builds the selected-window metrics with dated daily values', () => {
    const model = buildPopulatedStatsViewModel(summary, '7d', ENTITLED);

    expect(model.window).toEqual({ since: '7d', days: 7 });
    expect(model.firstSeenMs).toBe(Date.UTC(2026, 0, 1));
    expect(model.metrics).toEqual([
      {
        metric: 'runs',
        windowValue: 3,
        allTimeValue: 1234,
        daily: [
          { dayEpoch: 20454, value: 1 },
          { dayEpoch: 20455, value: 2 },
        ],
      },
      {
        metric: 'findings',
        windowValue: 6,
        allTimeValue: 5678,
        daily: [
          { dayEpoch: 20454, value: 2 },
          { dayEpoch: 20455, value: 4 },
        ],
      },
      {
        metric: 'secrets-blocked',
        windowValue: 3,
        allTimeValue: 9,
        daily: [
          { dayEpoch: 20454, value: 0 },
          { dayEpoch: 20455, value: 1 },
        ],
      },
      {
        metric: 'dependency-risks',
        windowValue: 2,
        allTimeValue: 10,
        daily: [
          { dayEpoch: 20454, value: 0 },
          { dayEpoch: 20455, value: 2 },
        ],
      },
    ]);
  });

  it('keeps the first-seen date null instead of inventing one', () => {
    const model = buildPopulatedStatsViewModel({ ...summary, firstSeenMs: null }, '7d', ENTITLED);

    expect(model.firstSeenMs).toBeNull();
  });

  it('keeps long daily series un-bucketed', () => {
    const dayEpochs = Array.from({ length: 62 }, (_, index) => 20454 + index);
    const longSummary: StatsSummary = {
      ...summary,
      daily: dayEpochs.map((dayEpoch) => ({ dayEpoch, runs: 1, findings: 0 })),
      dailySecretsBlocked: dayEpochs.map((dayEpoch) => ({ dayEpoch, count: 0 })),
      dailyDependencyRisks: dayEpochs.map((dayEpoch) => ({ dayEpoch, count: 0 })),
    };

    const model = buildPopulatedStatsViewModel(longSummary, 'all', ENTITLED);

    expect(model.metrics.map((row) => row.daily.length)).toEqual([62, 62, 62, 62]);
    expect(runsMetric(model)?.daily).toEqual(dayEpochs.map((dayEpoch) => ({ dayEpoch, value: 1 })));
  });

  it('uses the all-time blocked total and keeps every metric regardless of entitlement', () => {
    const model = buildPopulatedStatsViewModel(summary, 'all', {
      vortex: 'not_entitled',
      sca: 'not_enabled',
    });

    expect(model.window).toEqual({ since: 'all' });
    expect(model.metrics.map((row) => row.metric)).toEqual([
      'runs',
      'findings',
      'secrets-blocked',
      'dependency-risks',
    ]);
    expect(model.metrics.find((row) => row.metric === 'secrets-blocked')?.windowValue).toBe(9);
  });

  it('marks absent sections as null', () => {
    const model = buildPopulatedStatsViewModel({ ...summary, ...NO_OPTIONAL_SECTIONS }, '30d', {
      vortex: 'check_failed',
      sca: 'check_failed',
    });

    expect([
      model.analyzers,
      model.stopped,
      model.agents,
      model.callerCommands,
      model.topRules,
      model.triggers,
    ]).toEqual([null, null, null, null, null, null]);
  });

  it('reports zero shares when the denominators are zero', () => {
    const model = buildPopulatedStatsViewModel(
      {
        ...summary,
        agentBreakdown: [{ agent: 'codex', findings: 0, runs: 0 }],
        agentHitRate: { totalRuns: 0, runsWithFindings: 0 },
      },
      '30d',
      ENTITLED,
    );

    expect(model.agents).toEqual({
      total: 0,
      rows: [{ agent: 'codex', runs: 0, findings: 0, sharePercent: 0 }],
      hitRate: { runsWithFindings: 0, totalRuns: 0, hitPercent: 0 },
    });
  });

  it('returns the empty view-model without resolving entitlement when nothing was recorded', async () => {
    const resolveEntitlement = mock(() => Promise.resolve(ENTITLED));
    const nothingRecorded = { ...summary, allTime: { ...summary.allTime, totalRuns: 0 } };

    const model = await buildStatsViewModel(nothingRecorded, '30d', resolveEntitlement);

    expect(model).toEqual({ hasHistory: false });
    expect(resolveEntitlement).not.toHaveBeenCalled();
  });

  it('still reports history when only the selected window has no runs', async () => {
    const emptyWindow = { ...summary, totalRuns: 0, totalFindings: 0 };

    const model = await buildStatsViewModel(emptyWindow, '7d', () => Promise.resolve(ENTITLED));

    expect(model.hasHistory).toBe(true);
  });
});
