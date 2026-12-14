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

import {
  EXIT_CODE_SECRETS_FOUND,
  SECRETS_STOP_POINT_BY_CALLER_COMMAND,
} from '@/core/config-constants.ts';

import { SCA_ANALYZER, SECRETS_ANALYZER, VORTEX_ANALYZER } from './stats-constants.ts';
import type {
  StatsAgentHitRate,
  StatsAllTimeTotals,
  StatsAnalyzerTotal,
  StatsCallerCommandRuns,
  StatsDailyCount,
  StatsDailyPoint,
  StatsSecretTypeBreakdown,
  StatsSinceChoice,
  StatsStoppedBreakdown,
  StatsStopPoint,
  StatsTopRule,
  StatsTriggerShare,
} from './stats-summary-types.ts';
import type { StatsAnalyzer } from './store.ts';

export const DAY_MS = 86_400_000;

const STOP_POINT_RANK: Record<StatsStopPoint, number> = {
  commit: 0,
  prompt: 1,
  'file-read': 2,
  push: 3,
};

export interface RawRow {
  timestamp_ms: number;
  caller_command: string;
  exit_code: number | null;
  caller_agent: string;
  run_trigger: string;
  details: string;
}

export interface ParsedRow {
  timestampMs: number;
  dayEpoch: number;
  callerCommand: string;
  exitCode: number | null;
  callerAgent: string;
  runTrigger: string;
  analyzer: string;
  findingsCount: number;
  ruleCounts: Record<string, number>;
  stopPoint: StatsStopPoint | undefined;
  isSecretsBlocked: boolean;
}

export interface AggregateRow {
  dimension: string;
  key: string;
  runs: number;
  findings: number;
  runs_with_findings: number;
  blocked: number;
  first_seen_ms: number | null;
}

export interface RankedRule {
  ruleKey: string;
  count: number;
  ruleKeys: string[];
}

export interface WindowDependentFields {
  totalRuns: number;
  totalFindings: number;
  analyzers: StatsAnalyzerTotal[];
  callerCommandBreakdown: StatsCallerCommandRuns[];
  triggers: StatsTriggerShare[];
}

// Caps how many rules any view can show; a view row setting above it is clamped.
const TOP_RULES_LIMIT = 5;
const TOP_RULES_MIN_COUNT = 10;
const TOP_SECRET_TYPES_LIMIT = 2;
const SECRET_TYPE_OTHERS_LABEL = 'others';
const SECRET_TYPE_SUFFIX_PATTERN = / (?:should|must) not be disclosed\.?$/i;

function deriveSecretTypeLabel(message: string | null, ruleKey: string): string {
  if (!message) return ruleKey;
  return message.replace(SECRET_TYPE_SUFFIX_PATTERN, '').trim() || ruleKey;
}

export function parseRow(row: RawRow): ParsedRow {
  const details = JSON.parse(row.details) as {
    analyzer: string;
    findingsCount: number;
    ruleCounts?: Record<string, number>;
  };
  const stopPoint = SECRETS_STOP_POINT_BY_CALLER_COMMAND[row.caller_command] as
    StatsStopPoint | undefined;
  const isSecretsBlocked =
    details.analyzer === 'sonar-secrets' &&
    row.exit_code === EXIT_CODE_SECRETS_FOUND &&
    stopPoint !== undefined;
  return {
    timestampMs: row.timestamp_ms,
    dayEpoch: Math.floor(row.timestamp_ms / DAY_MS),
    callerCommand: row.caller_command,
    exitCode: row.exit_code,
    callerAgent: row.caller_agent,
    runTrigger: row.run_trigger,
    analyzer: details.analyzer,
    findingsCount: details.findingsCount,
    ruleCounts: details.ruleCounts ?? {},
    stopPoint,
    isSecretsBlocked,
  };
}

function fillDailyGaps<T extends { dayEpoch: number }>(
  rows: readonly T[],
  startDayEpoch: number,
  endDayEpoch: number,
  zeroRow: (dayEpoch: number) => T,
): T[] {
  const byDay = new Map(rows.map((row) => [row.dayEpoch, row]));
  const filled: T[] = [];
  for (let day = startDayEpoch; day <= endDayEpoch; day++) {
    filled.push(byDay.get(day) ?? zeroRow(day));
  }
  return filled;
}

export function sumBy<T>(items: readonly T[], fn: (item: T) => number): number {
  return items.reduce((sum, item) => sum + fn(item), 0);
}

function groupCounts<T>(items: readonly T[], keyFn: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFn(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

export function getAggregate(
  aggregates: readonly AggregateRow[],
  dimension: string,
  key: string,
): AggregateRow | undefined {
  return aggregates.find((a) => a.dimension === dimension && a.key === key);
}

function splitRuleAggregateKey(key: string): { analyzer: string; ruleKey: string } {
  const separatorIndex = key.indexOf(':');
  return { analyzer: key.slice(0, separatorIndex), ruleKey: key.slice(separatorIndex + 1) };
}

export function buildWindowFields(rows: readonly ParsedRow[]): WindowDependentFields {
  return {
    totalRuns: rows.length,
    totalFindings: sumBy(rows, (r) => r.findingsCount),
    analyzers: [...groupCounts(rows, (r) => r.analyzer)]
      .map(([analyzer, group]) => ({
        analyzer,
        runs: group.length,
        findings: sumBy(group, (r) => r.findingsCount),
      }))
      .sort(byRunsDescending),
    callerCommandBreakdown: [...groupCounts(rows, (r) => r.callerCommand)]
      .map(([command, group]) => ({ command, runs: group.length }))
      .sort(byRunsDescending),
    triggers: [...groupCounts(rows, (r) => r.runTrigger)].map(([trigger, group]) => ({
      trigger,
      runs: group.length,
    })),
  };
}

export function buildAllTimeFields(
  aggregates: readonly AggregateRow[],
  allTime: StatsAllTimeTotals,
): WindowDependentFields {
  return {
    totalRuns: allTime.totalRuns,
    totalFindings: allTime.totalFindings,
    analyzers: aggregates
      .filter((a) => a.dimension === 'analyzer')
      .map((a) => ({ analyzer: a.key, runs: a.runs, findings: a.findings }))
      .sort(byRunsDescending),
    callerCommandBreakdown: aggregates
      .filter((a) => a.dimension === 'caller_command')
      .map((a) => ({ command: a.key, runs: a.runs }))
      .sort(byRunsDescending),
    triggers: aggregates
      .filter((a) => a.dimension === 'trigger')
      .map((a) => ({ trigger: a.key, runs: a.runs })),
  };
}

export function windowStopped(rows: readonly ParsedRow[]): StatsStoppedBreakdown[] {
  const blocked = rows.filter((r) => r.isSecretsBlocked && r.stopPoint);
  return [...groupCounts(blocked, (r) => r.stopPoint as string)]
    .map(([point, group]) => ({
      point: point as StatsStopPoint,
      count: group.length,
    }))
    .sort(byStopPointRank);
}

export function windowAgentHitRate(rows: readonly ParsedRow[]): StatsAgentHitRate | null {
  if (rows.length === 0) return null;
  const runsWithFindings = rows.filter((r) => r.findingsCount > 0).length;
  return { runsWithFindings, totalRuns: rows.length };
}

export function allTimeAgentHitRate(globalAgg: AggregateRow | undefined): StatsAgentHitRate | null {
  if (!globalAgg || globalAgg.runs === 0) return null;
  return { runsWithFindings: globalAgg.runs_with_findings, totalRuns: globalAgg.runs };
}

/** Per-rule occurrence counts for one analyzer; rule keys are only comparable within an analyzer. */
export function windowRuleCounts(
  rows: readonly ParsedRow[],
  analyzer: StatsAnalyzer,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.analyzer !== analyzer) continue;
    for (const [ruleKey, count] of Object.entries(row.ruleCounts)) {
      counts.set(ruleKey, (counts.get(ruleKey) ?? 0) + count);
    }
  }
  return counts;
}

export function allTimeRuleCounts(
  aggregates: readonly AggregateRow[],
  analyzer: StatsAnalyzer,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const a of aggregates) {
    if (a.dimension !== 'rule') continue;
    const split = splitRuleAggregateKey(a.key);
    if (split.analyzer !== analyzer) continue;
    counts.set(split.ruleKey, (counts.get(split.ruleKey) ?? 0) + a.findings);
  }
  return counts;
}

export interface RuleGroup {
  count: number;
  /** Full ledger keys merged into the group. */
  ruleKeys: string[];
}

export interface RuleMessage {
  message: string;
  lastSeenMs: number;
}

/** Drops the repository prefix of a ledger key ("typescript:S2259" -> "S2259"). */
export function shortRuleKey(ruleKey: string): string {
  return splitRuleAggregateKey(ruleKey).ruleKey;
}

/** Merges the same rule reported under several language repositories, so ranking sees its total. */
export function groupRulesByShortKey(counts: ReadonlyMap<string, number>): Map<string, RuleGroup> {
  const groups = new Map<string, RuleGroup>();
  for (const [ruleKey, count] of counts) {
    const short = shortRuleKey(ruleKey);
    const group = groups.get(short) ?? { count: 0, ruleKeys: [] };
    group.count += count;
    group.ruleKeys.push(ruleKey);
    groups.set(short, group);
  }
  return groups;
}

/** Ranks pre-grouped rules, independent of whether the counts came from a window or all-time. */
export function rankTopRules(groups: ReadonlyMap<string, RuleGroup>): RankedRule[] {
  return [...groups.entries()]
    .filter(([, group]) => group.count >= TOP_RULES_MIN_COUNT)
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, TOP_RULES_LIMIT)
    .map(([ruleKey, group]) => ({ ruleKey, count: group.count, ruleKeys: group.ruleKeys }));
}

/** The title is the message most recently reported by any key of the rule. */
export function attachRuleMessages(
  ranked: readonly RankedRule[],
  messages: ReadonlyMap<string, RuleMessage>,
): StatsTopRule[] {
  return ranked.map(({ ruleKey, count, ruleKeys }) => {
    const latest = ruleKeys
      .flatMap((key) => {
        const entry = messages.get(key);
        return entry ? [{ key, ...entry }] : [];
      })
      .sort((a, b) => b.lastSeenMs - a.lastSeenMs || a.key.localeCompare(b.key))
      .at(0);
    return { ruleKey, count, message: latest?.message ?? null };
  });
}

export function buildSecretTypeBreakdown(
  counts: ReadonlyMap<string, number>,
  messages: ReadonlyMap<string, string>,
): StatsSecretTypeBreakdown[] {
  const countByLabel = new Map<string, number>();
  for (const [ruleKey, count] of counts) {
    const label = deriveSecretTypeLabel(messages.get(ruleKey) ?? null, ruleKey);
    countByLabel.set(label, (countByLabel.get(label) ?? 0) + count);
  }
  const sorted = [...countByLabel.entries()].sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, TOP_SECRET_TYPES_LIMIT).map(([label, count]) => ({ label, count }));
  const othersCount = sorted
    .slice(TOP_SECRET_TYPES_LIMIT)
    .reduce((sum, [, count]) => sum + count, 0);
  if (othersCount > 0) top.push({ label: SECRET_TYPE_OTHERS_LABEL, count: othersCount });
  return top;
}

export function windowDaily(
  rows: readonly ParsedRow[],
  startDayEpoch: number,
  endDayEpoch: number,
): StatsDailyPoint[] {
  const grouped = [...groupCounts(rows, (r) => String(r.dayEpoch))].map(([, group]) => ({
    dayEpoch: group[0].dayEpoch,
    runs: group.length,
    findings: sumBy(group, (r) => r.findingsCount),
  }));
  return fillDailyGaps(grouped, startDayEpoch, endDayEpoch, (dayEpoch) => ({
    dayEpoch,
    runs: 0,
    findings: 0,
  }));
}

export function windowDailySecretsBlocked(
  rows: readonly ParsedRow[],
  startDayEpoch: number,
  endDayEpoch: number,
): StatsDailyCount[] {
  const blocked = rows.filter((r) => r.isSecretsBlocked);
  const grouped = [...groupCounts(blocked, (r) => String(r.dayEpoch))].map(([, group]) => ({
    dayEpoch: group[0].dayEpoch,
    count: group.length,
  }));
  return fillDailyGaps(grouped, startDayEpoch, endDayEpoch, (dayEpoch) => ({ dayEpoch, count: 0 }));
}

/** Per-day sum of the findings one analyzer reported, zero-filled between the range bounds. */
function windowDailyFindings(
  rows: readonly ParsedRow[],
  analyzer: StatsAnalyzer,
  startDayEpoch: number,
  endDayEpoch: number,
): StatsDailyCount[] {
  const matching = rows.filter((r) => r.analyzer === analyzer);
  const grouped = [...groupCounts(matching, (r) => String(r.dayEpoch))].map(([, group]) => ({
    dayEpoch: group[0].dayEpoch,
    count: sumBy(group, (r) => r.findingsCount),
  }));
  return fillDailyGaps(grouped, startDayEpoch, endDayEpoch, (dayEpoch) => ({ dayEpoch, count: 0 }));
}

export function windowDailyDependencyRisks(
  rows: readonly ParsedRow[],
  startDayEpoch: number,
  endDayEpoch: number,
): StatsDailyCount[] {
  return windowDailyFindings(rows, SCA_ANALYZER, startDayEpoch, endDayEpoch);
}

export function windowDailySecretsDetected(
  rows: readonly ParsedRow[],
  startDayEpoch: number,
  endDayEpoch: number,
): StatsDailyCount[] {
  return windowDailyFindings(rows, SECRETS_ANALYZER, startDayEpoch, endDayEpoch);
}

export function windowDailyVortexIssues(
  rows: readonly ParsedRow[],
  startDayEpoch: number,
  endDayEpoch: number,
): StatsDailyCount[] {
  return windowDailyFindings(rows, VORTEX_ANALYZER, startDayEpoch, endDayEpoch);
}

export function resolveSinceMs(since: StatsSinceChoice): number {
  if (since === 'all') {
    return 0;
  }
  const days = Number.parseInt(since, 10);
  const todayStartMs = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  return todayStartMs - (days - 1) * DAY_MS;
}

function byStopPointRank(a: StatsStoppedBreakdown, b: StatsStoppedBreakdown): number {
  return STOP_POINT_RANK[a.point] - STOP_POINT_RANK[b.point];
}

export function byRunsDescending<T extends { runs: number }>(a: T, b: T): number {
  return b.runs - a.runs;
}
