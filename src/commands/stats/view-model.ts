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

import { sumBy } from '@/core/stats/stats-aggregation.ts';
import {
  HOOKS_TRIGGER,
  MANUAL_TRIGGER,
  SCA_ANALYZER,
  SECRETS_ANALYZER,
  VORTEX_ANALYZER,
} from '@/core/stats/stats-constants.ts';
import type {
  StatsAgentHitRate,
  StatsAnalyzerTotal,
  StatsCallerCommandRuns,
  StatsSecretTypeBreakdown,
  StatsStoppedBreakdown,
  StatsSummary,
  StatsTopRule,
  StatsTriggerShare,
} from '@/core/stats/stats-queries.ts';
import type { StatsAnalyzer } from '@/core/stats/store.ts';

import type { StatsEntitlement } from './entitlement.ts';

export const STATS_WINDOW = { since: '30d', days: 30 } as const;

export type StatsMetric =
  | 'runs'
  | 'findings'
  | 'secrets-blocked'
  | 'dependency-risks'
  | 'secrets-detected'
  | 'vortex-issues-found';

export interface StatsDailyValue {
  dayEpoch: number;
  value: number;
}

export interface StatsMetricRow {
  metric: StatsMetric;
  windowValue: number;
  allTimeValue: number;
  daily: StatsDailyValue[];
}

export interface StatsTotaledRows<T> {
  total: number;
  rows: T[];
}

export interface StatsAnalyzersViewModel {
  totalRuns: number;
  totalFindings: number;
  rows: StatsAnalyzerTotal[];
}

export interface StatsStoppedViewModel {
  total: number;
  entries: StatsStoppedBreakdown[];
  topSecretTypes: StatsSecretTypeBreakdown[];
}

export interface StatsAgentRow {
  agent: string;
  runs: number;
  findings: number;
  runsSharePercent: number;
}

export interface StatsAgentHitRateViewModel {
  runsWithFindings: number;
  totalRuns: number;
  hitPercent: number;
}

export interface StatsAgentsViewModel {
  totalRuns: number;
  totalFindings: number;
  rows: StatsAgentRow[];
  hitRate: StatsAgentHitRateViewModel | null;
}

export type StatsCallerCommandsViewModel = StatsTotaledRows<StatsCallerCommandRuns>;

export interface StatsTriggersViewModel {
  hooksRuns: number;
  manualRuns: number;
  hooksPercent: number;
  manualPercent: number;
}

export interface PopulatedStatsViewModel {
  hasHistory: true;
  window: typeof STATS_WINDOW;
  entitlement: StatsEntitlement;
  firstSeenMs: number | null;
  metrics: StatsMetricRow[];
  analyzers: StatsAnalyzersViewModel | null;
  stopped: StatsStoppedViewModel | null;
  agents: StatsAgentsViewModel | null;
  callerCommands: StatsCallerCommandsViewModel | null;
  topRules: StatsTopRule[] | null;
  triggers: StatsTriggersViewModel | null;
}

export interface EmptyStatsViewModel {
  hasHistory: false;
}

export type StatsViewModel = EmptyStatsViewModel | PopulatedStatsViewModel;

const EMPTY_STATS_VIEW_MODEL: EmptyStatsViewModel = { hasHistory: false };

const PERCENT_MULTIPLIER = 100;

export async function buildStatsViewModel(
  summary: StatsSummary,
  resolveEntitlement: () => Promise<StatsEntitlement>,
): Promise<StatsViewModel> {
  if (summary.allTime.totalRuns === 0) {
    return EMPTY_STATS_VIEW_MODEL;
  }
  return buildPopulatedStatsViewModel(summary, await resolveEntitlement());
}

export function buildPopulatedStatsViewModel(
  summary: StatsSummary,
  entitlement: StatsEntitlement,
): PopulatedStatsViewModel {
  return {
    hasHistory: true,
    window: STATS_WINDOW,
    entitlement,
    firstSeenMs: summary.firstSeenMs,
    metrics: buildMetrics(summary),
    analyzers: buildAnalyzers(summary.analyzers),
    stopped: buildStopped(summary),
    agents: buildAgents(summary),
    callerCommands: buildCallerCommands(summary.callerCommandBreakdown),
    topRules: summary.topRules.length === 0 ? null : summary.topRules,
    triggers: buildTriggers(summary.triggers),
  };
}

function buildMetrics(summary: StatsSummary): StatsMetricRow[] {
  return [
    {
      metric: 'runs',
      windowValue: summary.totalRuns,
      allTimeValue: summary.allTime.totalRuns,
      daily: toDailyValues(summary.daily, (day) => day.runs),
    },
    {
      metric: 'findings',
      windowValue: summary.totalFindings,
      allTimeValue: summary.allTime.totalFindings,
      daily: toDailyValues(summary.daily, (day) => day.findings),
    },
    {
      metric: 'secrets-blocked',
      windowValue: sumBy(summary.stopped, (entry) => entry.count),
      allTimeValue: summary.allTime.secretsBlockedTotal,
      daily: toDailyValues(summary.dailySecretsBlocked, (day) => day.count),
    },
    {
      metric: 'dependency-risks',
      windowValue: windowFindings(summary, SCA_ANALYZER),
      allTimeValue: summary.allTime.dependencyRisksTotal,
      daily: toDailyValues(summary.dailyDependencyRisks, (day) => day.count),
    },
    {
      metric: 'secrets-detected',
      windowValue: windowFindings(summary, SECRETS_ANALYZER),
      allTimeValue: summary.allTime.secretsDetectedTotal,
      daily: toDailyValues(summary.dailySecretsDetected, (day) => day.count),
    },
    {
      metric: 'vortex-issues-found',
      windowValue: windowFindings(summary, VORTEX_ANALYZER),
      allTimeValue: summary.allTime.vortexIssuesTotal,
      daily: toDailyValues(summary.dailyVortexIssues, (day) => day.count),
    },
  ];
}

function windowFindings(summary: StatsSummary, analyzer: StatsAnalyzer): number {
  return summary.analyzers.find((row) => row.analyzer === analyzer)?.findings ?? 0;
}

function buildAnalyzers(rows: StatsAnalyzerTotal[]): StatsAnalyzersViewModel | null {
  if (rows.length === 0) {
    return null;
  }
  return {
    totalRuns: sumBy(rows, (row) => row.runs),
    totalFindings: sumBy(rows, (row) => row.findings),
    rows,
  };
}

function buildStopped(summary: StatsSummary): StatsStoppedViewModel | null {
  const { stopped, topSecretTypes } = summary;
  if (stopped.length === 0) {
    return null;
  }
  return { total: sumBy(stopped, (entry) => entry.count), entries: stopped, topSecretTypes };
}

function buildAgents(summary: StatsSummary): StatsAgentsViewModel | null {
  const { agentBreakdown, agentHitRate } = summary;
  if (agentBreakdown.length === 0) {
    return null;
  }
  const totalRuns = sumBy(agentBreakdown, (row) => row.runs);
  return {
    totalRuns,
    totalFindings: sumBy(agentBreakdown, (row) => row.findings),
    rows: agentBreakdown.map((row) => ({
      ...row,
      runsSharePercent: percentOf(row.runs, totalRuns),
    })),
    hitRate: toHitRate(agentHitRate),
  };
}

function toHitRate(hitRate: StatsAgentHitRate | null): StatsAgentHitRateViewModel | null {
  if (!hitRate) {
    return null;
  }
  const { runsWithFindings, totalRuns } = hitRate;
  return { runsWithFindings, totalRuns, hitPercent: percentOf(runsWithFindings, totalRuns) };
}

function buildCallerCommands(rows: StatsCallerCommandRuns[]): StatsCallerCommandsViewModel | null {
  return rows.length === 0 ? null : { total: sumBy(rows, (row) => row.runs), rows };
}

function buildTriggers(triggers: readonly StatsTriggerShare[]): StatsTriggersViewModel | null {
  const hooks = triggers.find((row) => row.trigger === HOOKS_TRIGGER)?.runs ?? 0;
  const manual = triggers.find((row) => row.trigger === MANUAL_TRIGGER)?.runs ?? 0;
  const total = hooks + manual;
  if (total === 0) {
    return null;
  }
  return {
    hooksRuns: hooks,
    manualRuns: manual,
    hooksPercent: percentOf(hooks, total),
    manualPercent: percentOf(manual, total),
  };
}

function toDailyValues<T extends { dayEpoch: number }>(
  points: readonly T[],
  valueOf: (point: T) => number,
): StatsDailyValue[] {
  return points.map((point) => ({ dayEpoch: point.dayEpoch, value: valueOf(point) }));
}

function percentOf(count: number, total: number): number {
  return total > 0 ? Math.round((count / total) * PERCENT_MULTIPLIER) : 0;
}
