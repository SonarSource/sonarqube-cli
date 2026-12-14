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

import { describe, expect, it } from 'bun:test';

import {
  type AggregateRow,
  allTimeRuleCounts,
  attachRuleMessages,
  groupRulesByShortKey,
  type ParsedRow,
  rankTopRules,
  shortRuleKey,
  windowDailyDependencyRisks,
  windowDailySecretsDetected,
  windowDailyVortexIssues,
  windowRuleCounts,
} from '@/core/stats/stats-aggregation.ts';

function parsedRow(analyzer: string, ruleCounts: Record<string, number>): ParsedRow {
  return {
    timestampMs: 0,
    dayEpoch: 0,
    callerCommand: 'analyze sqaa',
    exitCode: 0,
    callerAgent: 'claude',
    runTrigger: 'manual',
    analyzer,
    findingsCount: 0,
    ruleCounts,
    stopPoint: undefined,
    isSecretsBlocked: false,
  };
}

function aggregate(dimension: string, key: string, findings: number): AggregateRow {
  return {
    dimension,
    key,
    runs: 0,
    findings,
    runs_with_findings: 0,
    blocked: 0,
    first_seen_ms: null,
  };
}

describe('windowRuleCounts', () => {
  it('sums counts for the requested analyzer only', () => {
    const rows = [
      parsedRow('sqaa', { 'typescript:S2259': 3 }),
      parsedRow('sqaa', { 'typescript:S2259': 4, 'java:S1': 1 }),
      parsedRow('sonar-secrets', { 'secrets:S6290': 9 }),
    ];

    expect([...windowRuleCounts(rows, 'sqaa')]).toEqual([
      ['typescript:S2259', 7],
      ['java:S1', 1],
    ]);
  });
});

describe('allTimeRuleCounts', () => {
  it('keeps rule aggregates of the requested analyzer and strips the analyzer prefix', () => {
    const aggregates = [
      aggregate('rule', 'sqaa:typescript:S2259', 12),
      aggregate('rule', 'sonar-secrets:secrets:S6290', 40),
      aggregate('analyzer', 'sqaa', 5),
    ];

    expect([...allTimeRuleCounts(aggregates, 'sqaa')]).toEqual([['typescript:S2259', 12]]);
  });
});

function groups(entries: Record<string, number>): ReturnType<typeof groupRulesByShortKey> {
  return groupRulesByShortKey(new Map(Object.entries(entries)));
}

describe('groupRulesByShortKey', () => {
  it('sums the same rule reported under several repositories and keeps its full keys', () => {
    const result = groups({ 'typescript:S2259': 6, 'java:S2259': 7, 'java:S1': 2 });

    expect([...result]).toEqual([
      ['S2259', { count: 13, ruleKeys: ['typescript:S2259', 'java:S2259'] }],
      ['S1', { count: 2, ruleKeys: ['java:S1'] }],
    ]);
  });

  it('treats a key without a colon as its own short key', () => {
    expect([...groups({ custom: 3, 'java:custom': 4 })]).toEqual([
      ['custom', { count: 7, ruleKeys: ['custom', 'java:custom'] }],
    ]);
  });

  it.each([
    ['', ''],
    ['S1', 'S1'],
    ['java:S1', 'S1'],
    ['a/b:c:d', 'c:d'],
    ['java:', ''],
  ])('derives the short key of %j as %j, cutting at the first colon only', (key, expected) => {
    expect(shortRuleKey(key)).toBe(expected);
  });
});

describe('rankTopRules', () => {
  it('orders by count descending and breaks ties by rule key', () => {
    const ranked = rankTopRules(groups({ 'x:S2': 20, 'x:S9': 20, 'x:S3': 50 }));

    expect(ranked.map((rule) => rule.ruleKey)).toEqual(['S3', 'S2', 'S9']);
  });

  it('ranks the merged count, so parts below the minimum can pass together', () => {
    const ranked = rankTopRules(groups({ 'typescript:S5': 6, 'java:S5': 6, 'java:S6': 9 }));

    expect(ranked).toEqual([{ ruleKey: 'S5', count: 12, ruleKeys: ['typescript:S5', 'java:S5'] }]);
  });

  it('drops rules under the minimum count and caps the list at five rules', () => {
    const entries = Object.fromEntries(
      ['a', 'b', 'c', 'd', 'e', 'f'].map((id, i) => [`r:${id}`, 100 - i]),
    );

    const ranked = rankTopRules(groups({ ...entries, 'r:rare': 9 }));

    expect(ranked.map((rule) => rule.ruleKey)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('attachRuleMessages', () => {
  const ranked = [{ ruleKey: 'S1', count: 12, ruleKeys: ['typescript:S1', 'java:S1'] }];

  it('picks the message reported most recently by any key of the rule', () => {
    const messages = new Map([
      ['typescript:S1', { message: 'Older', lastSeenMs: 100 }],
      ['java:S1', { message: 'Newer', lastSeenMs: 200 }],
    ]);

    expect(attachRuleMessages(ranked, messages)).toEqual([
      { ruleKey: 'S1', count: 12, message: 'Newer' },
    ]);
  });

  it('breaks a last-seen tie by full key', () => {
    const messages = new Map([
      ['typescript:S1', { message: 'TypeScript', lastSeenMs: 100 }],
      ['java:S1', { message: 'Java', lastSeenMs: 100 }],
    ]);

    expect(attachRuleMessages(ranked, messages)[0].message).toBe('Java');
  });

  it('uses the only recorded message and falls back to null when none exists', () => {
    const only = new Map([['typescript:S1', { message: 'Only', lastSeenMs: 1 }]]);

    expect(attachRuleMessages(ranked, only)[0].message).toBe('Only');
    expect(attachRuleMessages(ranked, new Map())[0].message).toBeNull();
  });
});

describe('per-analyzer daily findings', () => {
  const DAY = 20_000;
  const dayRow = (analyzer: string, dayEpoch: number, findingsCount: number): ParsedRow => ({
    ...parsedRow(analyzer, {}),
    dayEpoch,
    findingsCount,
  });
  const counts = (days: { count: number }[]): number[] => days.map((d) => d.count);

  const rows = [
    dayRow('sonar-secrets', DAY, 2),
    dayRow('sonar-secrets', DAY, 3),
    dayRow('sonar-secrets', DAY + 2, 1),
    dayRow('sqaa', DAY + 1, 7),
    dayRow('sqaa', DAY + 2, 4),
    dayRow('sca-scanner-cli', DAY + 2, 9),
  ];

  it('sums the findings of each analyzer per day and counts no other analyzer', () => {
    expect(counts(windowDailySecretsDetected(rows, DAY, DAY + 2))).toEqual([5, 0, 1]);
    expect(counts(windowDailyVortexIssues(rows, DAY, DAY + 2))).toEqual([0, 7, 4]);
    expect(counts(windowDailyDependencyRisks(rows, DAY, DAY + 2))).toEqual([0, 0, 9]);
  });

  it('sums sonar-secrets findings, not the number of runs', () => {
    expect(counts(windowDailySecretsDetected([dayRow('sonar-secrets', DAY, 0)], DAY, DAY))).toEqual(
      [0],
    );
    expect(counts(windowDailySecretsDetected([dayRow('sonar-secrets', DAY, 6)], DAY, DAY))).toEqual(
      [6],
    );
  });

  it('pads days with no run through the whole range, newest day last', () => {
    const daily = windowDailyVortexIssues(rows, DAY - 2, DAY + 3);

    expect(daily.map((d) => d.dayEpoch)).toEqual([
      DAY - 2,
      DAY - 1,
      DAY,
      DAY + 1,
      DAY + 2,
      DAY + 3,
    ]);
    expect(counts(daily)).toEqual([0, 0, 0, 7, 4, 0]);
  });

  it('ignores a day outside the requested range', () => {
    expect(counts(windowDailySecretsDetected(rows, DAY + 1, DAY + 2))).toEqual([0, 1]);
  });

  it('returns a single zero day for an empty ledger', () => {
    expect(windowDailyVortexIssues([], DAY, DAY)).toEqual([{ dayEpoch: DAY, count: 0 }]);
  });
});
