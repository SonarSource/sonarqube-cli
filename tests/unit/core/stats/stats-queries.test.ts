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

import type { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';

import { openStatsDb } from '@/core/stats/db.ts';
import { queryStatsSummary } from '@/core/stats/stats-queries.ts';

import { useTempSonarUserHome } from './_helpers.ts';

const DAY_MS = 86_400_000;

interface EventOptions {
  timestampMs: number;
  callerCommand: string;
  exitCode: number | null;
  callerAgent: string;
  runTrigger: 'hooks' | 'manual';
  analyzer: string;
  findingsCount: number;
  ruleCounts?: Record<string, number>;
}

function insertEvent(db: Database, event: EventOptions): void {
  db.prepare(
    `INSERT INTO stats_events (timestamp_ms, event_class, caller_command, exit_code, caller_agent, run_trigger, details)
     VALUES (?, 'analyzer', ?, ?, ?, ?, ?)`,
  ).run(
    event.timestampMs,
    event.callerCommand,
    event.exitCode,
    event.callerAgent,
    event.runTrigger,
    JSON.stringify({
      eventClass: 'analyzer',
      analyzer: event.analyzer,
      findingsCount: event.findingsCount,
      ruleCounts: event.ruleCounts,
    }),
  );
}

function insertRuleMessage(db: Database, ruleKey: string, message: string): void {
  db.prepare(
    'INSERT INTO rule_descriptions (rule_key, message, last_seen_ms) VALUES (?, ?, ?)',
  ).run(ruleKey, message, Date.now());
}

interface AggregateOptions {
  runs?: number;
  findings?: number;
  runsWithFindings?: number;
  blocked?: number;
  firstSeenMs?: number | null;
}

function insertAggregate(
  db: Database,
  dimension: string,
  key: string,
  options: AggregateOptions,
): void {
  db.prepare(
    `INSERT INTO stats_aggregates (dimension, key, runs, findings, runs_with_findings, blocked, first_seen_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    dimension,
    key,
    options.runs ?? 0,
    options.findings ?? 0,
    options.runsWithFindings ?? 0,
    options.blocked ?? 0,
    options.firstSeenMs ?? null,
  );
}

function baseEvent(overrides: Partial<EventOptions> = {}): EventOptions {
  return {
    timestampMs: Date.now(),
    callerCommand: 'analyze secrets',
    exitCode: 0,
    callerAgent: 'claude',
    runTrigger: 'manual',
    analyzer: 'sonar-secrets',
    findingsCount: 0,
    ...overrides,
  };
}

describe('queryStatsSummary', () => {
  useTempSonarUserHome('cli-stats-queries-test-');

  it('returns zero totals and no entitlement-relevant state on an empty ledger', () => {
    const summary = queryStatsSummary('30d');

    expect(summary.totalRuns).toBe(0);
    expect(summary.totalFindings).toBe(0);
    expect(summary.firstSeenMs).toBeNull();
    expect(summary.agentHitRate).toBeNull();
    expect(summary.analyzers).toEqual([]);
  });

  it('windowed totals (7d/14d/30d) come from surviving stats_events rows, not the aggregate', () => {
    const db = openStatsDb();
    insertEvent(db, baseEvent({ findingsCount: 2, ruleCounts: { 'secrets:aws-key': 2 } }));
    insertAggregate(db, 'global', '', { runs: 999, findings: 999 });
    db.close();

    const summary = queryStatsSummary('30d');

    expect(summary.totalRuns).toBe(1);
    expect(summary.totalFindings).toBe(2);
    expect(summary.analyzers).toEqual([{ analyzer: 'sonar-secrets', runs: 1, findings: 2 }]);
  });

  it('windowed agentHitRate comes from surviving stats_events rows, not the all-time aggregate', () => {
    const db = openStatsDb();
    insertEvent(db, baseEvent({ findingsCount: 1 }));
    insertEvent(db, baseEvent({ findingsCount: 0 }));
    insertEvent(db, baseEvent({ findingsCount: 0 }));
    // Deliberately different from the window's real 1-of-3 hit rate above.
    insertAggregate(db, 'global', '', { runs: 999, runsWithFindings: 999 });
    db.close();

    const summary = queryStatsSummary('30d');

    expect(summary.agentHitRate).toEqual({ runsWithFindings: 1, totalRuns: 3 });
  });

  it('excludes rows older than the requested window', () => {
    const db = openStatsDb();
    insertEvent(db, baseEvent({ timestampMs: Date.now() - 60 * DAY_MS }));
    insertEvent(db, baseEvent({ timestampMs: Date.now() }));
    db.close();

    const summary = queryStatsSummary('30d');

    expect(summary.totalRuns).toBe(1);
  });

  it('an all-time query sources totals and breakdowns from stats_aggregates, not surviving raw rows', () => {
    const db = openStatsDb();
    const trueFirstSeenMs = Date.now() - 400 * DAY_MS;
    insertAggregate(db, 'global', '', {
      runs: 500,
      findings: 300,
      runsWithFindings: 200,
      blocked: 40,
      firstSeenMs: trueFirstSeenMs,
    });
    insertAggregate(db, 'analyzer', 'sonar-secrets', { runs: 500, findings: 300 });
    insertAggregate(db, 'agent', 'claude', { runs: 500, findings: 300 });
    // Only one row survives retention — far short of the true history above.
    insertEvent(db, baseEvent({ findingsCount: 1 }));
    db.close();

    const summary = queryStatsSummary('all');

    expect(summary.totalRuns).toBe(500);
    expect(summary.totalFindings).toBe(300);
    expect(summary.firstSeenMs).toBe(trueFirstSeenMs);
    expect(summary.agentHitRate).toEqual({ runsWithFindings: 200, totalRuns: 500 });
    expect(summary.analyzers).toEqual([{ analyzer: 'sonar-secrets', runs: 500, findings: 300 }]);
  });

  it('an all-time query attributes topSecretTypes findings to the right rule even when a non-secrets rule aggregate sorts earlier', () => {
    const db = openStatsDb();
    insertRuleMessage(db, 'secrets:aws-key', 'AWS access keys should not be disclosed');
    insertRuleMessage(db, 'secrets:github-token', 'GitHub tokens should not be disclosed');
    // Inserted before the secrets rows so a naive re-index-by-position after filtering
    // by analyzer would pull this row's findings instead.
    insertAggregate(db, 'rule', 'sqaa:typescript:S1234', { findings: 999 });
    insertAggregate(db, 'rule', 'sonar-secrets:secrets:aws-key', { findings: 50 });
    insertAggregate(db, 'rule', 'sonar-secrets:secrets:github-token', { findings: 30 });
    db.close();

    const summary = queryStatsSummary('all');

    expect(summary.topSecretTypes).toEqual([
      { label: 'AWS access keys', count: 50 },
      { label: 'GitHub tokens', count: 30 },
    ]);
  });

  it('an all-time query ranks Vortex rules only, ignoring the same key under other analyzers', () => {
    const db = openStatsDb();
    insertRuleMessage(db, 'shared:S6290', 'Shared rule message');
    insertAggregate(db, 'rule', 'sonar-secrets:shared:S6290', { findings: 40 });
    insertAggregate(db, 'rule', 'sca-scanner-cli:VULNERABILITY:HIGH', { findings: 50 });
    insertAggregate(db, 'rule', 'sqaa:shared:S6290', { findings: 12 });
    db.close();

    const summary = queryStatsSummary('all');

    expect(summary.topRules).toEqual([
      { ruleKey: 'S6290', count: 12, message: 'Shared rule message' },
    ]);
  });

  it('a windowed query ranks Vortex rules only, ignoring secrets and dependency rules', () => {
    const db = openStatsDb();
    insertEvent(
      db,
      baseEvent({
        analyzer: 'sonar-secrets',
        findingsCount: 30,
        ruleCounts: { 'secrets:S6290': 30 },
      }),
    );
    insertEvent(
      db,
      baseEvent({
        analyzer: 'sca-scanner-cli',
        findingsCount: 30,
        ruleCounts: { 'VULNERABILITY:HIGH': 30 },
      }),
    );
    insertEvent(
      db,
      baseEvent({ analyzer: 'sqaa', findingsCount: 11, ruleCounts: { 'typescript:S2259': 11 } }),
    );
    db.close();

    const summary = queryStatsSummary('30d');

    expect(summary.topRules).toEqual([{ ruleKey: 'S2259', count: 11, message: null }]);
  });

  it('an all-time query merges the same rule across languages before applying the minimum', () => {
    const db = openStatsDb();
    insertAggregate(db, 'rule', 'sqaa:typescript:S2259', { findings: 6 });
    insertAggregate(db, 'rule', 'sqaa:java:S2259', { findings: 6 });
    insertAggregate(db, 'rule', 'sqaa:java:S1', { findings: 9 });
    db.close();

    expect(queryStatsSummary('all').topRules).toEqual([
      { ruleKey: 'S2259', count: 12, message: null },
    ]);
  });

  it('a windowed query merges the same rule across languages before applying the minimum', () => {
    const db = openStatsDb();
    insertEvent(
      db,
      baseEvent({
        analyzer: 'sqaa',
        findingsCount: 12,
        ruleCounts: { 'typescript:S2259': 6, 'java:S2259': 6, 'java:S1': 9, plain: 10 },
      }),
    );
    db.close();

    expect(queryStatsSummary('30d').topRules).toEqual([
      { ruleKey: 'S2259', count: 12, message: null },
      { ruleKey: 'plain', count: 10, message: null },
    ]);
  });

  it('uses the most recently reported message of a merged rule as its title', () => {
    const db = openStatsDb();
    const insert = db.prepare(
      'INSERT INTO rule_descriptions (rule_key, message, last_seen_ms) VALUES (?, ?, ?)',
    );
    insert.run('typescript:S2259', 'Older TypeScript message', 100);
    insert.run('java:S2259', 'Newer Java message', 200);
    insertAggregate(db, 'rule', 'sqaa:typescript:S2259', { findings: 67 });
    insertAggregate(db, 'rule', 'sqaa:java:S2259', { findings: 65 });
    db.close();

    expect(queryStatsSummary('all').topRules).toEqual([
      { ruleKey: 'S2259', count: 132, message: 'Newer Java message' },
    ]);
  });

  it('breaks a last-seen tie between merged keys by full rule key', () => {
    const db = openStatsDb();
    const insert = db.prepare(
      'INSERT INTO rule_descriptions (rule_key, message, last_seen_ms) VALUES (?, ?, ?)',
    );
    insert.run('typescript:S2259', 'TypeScript message', 100);
    insert.run('java:S2259', 'Java message', 100);
    insertAggregate(db, 'rule', 'sqaa:typescript:S2259', { findings: 10 });
    insertAggregate(db, 'rule', 'sqaa:java:S2259', { findings: 10 });
    db.close();

    expect(queryStatsSummary('all').topRules[0].message).toBe('Java message');
  });

  it('known gap: in an all-time query, `stopped` reflects only surviving rows, unlike allTime.secretsBlockedTotal', () => {
    const db = openStatsDb();
    insertAggregate(db, 'global', '', { blocked: 40 });
    insertEvent(
      db,
      baseEvent({ callerCommand: 'git-pre-commit', runTrigger: 'hooks', exitCode: 51 }),
    );
    db.close();

    const summary = queryStatsSummary('all');

    expect(summary.allTime.secretsBlockedTotal).toBe(40);
    expect(summary.stopped).toEqual([{ point: 'commit', count: 1 }]);
  });

  it('sorts windowed analyzers by runs descending regardless of insertion order', () => {
    const db = openStatsDb();
    insertEvent(db, baseEvent({ analyzer: 'sca-scanner-cli' }));
    insertEvent(db, baseEvent({ analyzer: 'sonar-secrets' }));
    insertEvent(db, baseEvent({ analyzer: 'sonar-secrets' }));
    db.close();

    const summary = queryStatsSummary('30d');

    expect(summary.analyzers.map((row) => row.analyzer)).toEqual([
      'sonar-secrets',
      'sca-scanner-cli',
    ]);
  });

  it('an all-time query sorts analyzers by runs descending regardless of insertion order', () => {
    const db = openStatsDb();
    insertAggregate(db, 'analyzer', 'sca-scanner-cli', { runs: 1 });
    insertAggregate(db, 'analyzer', 'sonar-secrets', { runs: 5 });
    db.close();

    const summary = queryStatsSummary('all');

    expect(summary.analyzers.map((row) => row.analyzer)).toEqual([
      'sonar-secrets',
      'sca-scanner-cli',
    ]);
  });

  it('sorts the agent breakdown by runs descending, not by findings', () => {
    const db = openStatsDb();
    insertAggregate(db, 'agent', 'codex', { runs: 1, findings: 9 });
    insertAggregate(db, 'agent', 'claude', { runs: 5, findings: 1 });
    db.close();

    const summary = queryStatsSummary('30d');

    expect(summary.agentBreakdown).toEqual([
      { agent: 'claude', runs: 5, findings: 1 },
      { agent: 'codex', runs: 1, findings: 9 },
    ]);
  });

  it('orders `stopped` by workflow stop point regardless of insertion order or counts', () => {
    const db = openStatsDb();
    for (const callerCommand of [
      'git-pre-push',
      'git-pre-push',
      'claude-pre-tool-use',
      'agent-prompt-submit',
      'git-pre-commit',
    ]) {
      insertEvent(db, baseEvent({ callerCommand, runTrigger: 'hooks', exitCode: 51 }));
    }
    db.close();

    const summary = queryStatsSummary('30d');

    expect(summary.stopped).toEqual([
      { point: 'commit', count: 1 },
      { point: 'prompt', count: 1 },
      { point: 'file-read', count: 1 },
      { point: 'push', count: 2 },
    ]);
  });

  it('fills days with no activity as zero in the daily series', () => {
    const db = openStatsDb();
    insertEvent(db, baseEvent({ timestampMs: Date.now() - 2 * DAY_MS }));
    insertEvent(db, baseEvent({ timestampMs: Date.now() }));
    db.close();

    const summary = queryStatsSummary('7d');

    const runsByDay = summary.daily.map((d) => d.runs);
    expect(runsByDay.filter((runs) => runs === 0).length).toBeGreaterThanOrEqual(1);
    expect(runsByDay.reduce((sum, runs) => sum + runs, 0)).toBe(2);
  });

  it('charts the same totals the summary box shows for secrets, Vortex issues and dependency risks', () => {
    const db = openStatsDb();
    const at = (daysAgo: number): number => Date.now() - daysAgo * DAY_MS;
    insertEvent(db, baseEvent({ timestampMs: at(0), analyzer: 'sonar-secrets', findingsCount: 2 }));
    insertEvent(db, baseEvent({ timestampMs: at(3), analyzer: 'sonar-secrets', findingsCount: 3 }));
    insertEvent(db, baseEvent({ timestampMs: at(3), analyzer: 'sonar-secrets', findingsCount: 0 }));
    insertEvent(db, baseEvent({ timestampMs: at(5), analyzer: 'sqaa', findingsCount: 7 }));
    insertEvent(db, baseEvent({ timestampMs: at(1), analyzer: 'sqaa', findingsCount: 4 }));
    insertEvent(
      db,
      baseEvent({ timestampMs: at(2), analyzer: 'sca-scanner-cli', findingsCount: 9 }),
    );
    insertEvent(db, baseEvent({ timestampMs: at(40), analyzer: 'sqaa', findingsCount: 100 }));
    db.close();

    const summary = queryStatsSummary('30d');

    const found = (analyzer: string): number =>
      summary.analyzers.find((row) => row.analyzer === analyzer)?.findings ?? 0;
    const total = (days: { count: number }[]): number => days.reduce((sum, d) => sum + d.count, 0);
    expect(total(summary.dailySecretsDetected)).toBe(found('sonar-secrets'));
    expect(total(summary.dailyVortexIssues)).toBe(found('sqaa'));
    expect(total(summary.dailyDependencyRisks)).toBe(found('sca-scanner-cli'));
    expect([found('sonar-secrets'), found('sqaa'), found('sca-scanner-cli')]).toEqual([5, 11, 9]);
  });

  it('keeps the all-time secrets and Vortex totals from the analyzer aggregates', () => {
    const db = openStatsDb();
    insertAggregate(db, 'global', '', { runs: 3, findings: 30 });
    insertAggregate(db, 'analyzer', 'sonar-secrets', { runs: 1, findings: 12 });
    insertAggregate(db, 'analyzer', 'sqaa', { runs: 2, findings: 18 });
    db.close();

    const { allTime } = queryStatsSummary('30d');

    expect([allTime.secretsDetectedTotal, allTime.vortexIssuesTotal]).toEqual([12, 18]);
  });

  it('derives a secret type label by stripping the disclosure suffix, bucketing the rest as "others"', () => {
    const db = openStatsDb();
    insertRuleMessage(db, 'secrets:aws-key', 'AWS access keys should not be disclosed');
    insertRuleMessage(db, 'secrets:github-token', 'GitHub tokens should not be disclosed');
    insertRuleMessage(db, 'secrets:slack-webhook', 'Slack webhook URLs must not be disclosed.');
    insertEvent(
      db,
      baseEvent({
        findingsCount: 1,
        ruleCounts: { 'secrets:aws-key': 5, 'secrets:github-token': 3 },
      }),
    );
    insertEvent(
      db,
      baseEvent({
        timestampMs: Date.now() - 1,
        findingsCount: 1,
        ruleCounts: { 'secrets:slack-webhook': 1 },
      }),
    );
    db.close();

    const summary = queryStatsSummary('30d');

    expect(summary.topSecretTypes).toEqual([
      { label: 'AWS access keys', count: 5 },
      { label: 'GitHub tokens', count: 3 },
      { label: 'others', count: 1 },
    ]);
  });

  it('excludes rules below the minimum occurrence count from topRules', () => {
    const db = openStatsDb();
    insertEvent(
      db,
      baseEvent({
        analyzer: 'sqaa',
        findingsCount: 9,
        ruleCounts: { 'typescript:S1234': 9 },
      }),
    );
    db.close();

    const summary = queryStatsSummary('30d');

    expect(summary.topRules).toEqual([]);
  });
});
