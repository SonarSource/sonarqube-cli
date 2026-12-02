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

import type { StatsEntitlement } from '@/commands/stats/entitlement.ts';
import { renderTextSummary } from '@/commands/stats/text-report.ts';
import { buildPopulatedStatsViewModel } from '@/commands/stats/view-model.ts';
import { VORTEX_PRODUCT_URL } from '@/core/config-constants.ts';
import type { StatsAnalyzerTotal, StatsSummary } from '@/core/stats/stats-queries.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';

const ENTITLED: StatsEntitlement = { vortex: 'enabled', sca: 'enabled' };
const NOTE_MAX_LINE_AT_80_COLUMNS = 75;

function summaryWith(analyzers: StatsAnalyzerTotal[]): StatsSummary {
  return {
    sinceMs: 0,
    firstSeenMs: Date.UTC(2026, 0, 1),
    totalRuns: 0,
    totalFindings: 0,
    allTime: { totalRuns: 1, totalFindings: 0, secretsBlockedTotal: 0, dependencyRisksTotal: 0 },
    analyzers,
    stopped: [],
    topSecretTypes: [],
    agentHitRate: null,
    agentBreakdown: [],
    callerCommandBreakdown: [],
    triggers: [],
    topRules: [],
    daily: [],
    dailySecretsBlocked: [],
    dailyDependencyRisks: [],
  };
}

function noteLines(summary: StatsSummary, entitlement: StatsEntitlement): string[] {
  const console = new FakeConsole();
  renderTextSummary(buildPopulatedStatsViewModel(summary, entitlement), console);
  const note = console.calls.find((call) => call.method === 'note');
  return (note?.args[0] as string[]).map((line) => Bun.stripANSI(line));
}

describe('stats summary box', () => {
  it('renders one aligned row per analyzer with runs and findings', () => {
    const lines = noteLines(
      summaryWith([
        { analyzer: 'sonar-secrets', runs: 167, findings: 25 },
        { analyzer: 'sqaa', runs: 203, findings: 340 },
        { analyzer: 'sca-scanner-cli', runs: 31, findings: 11 },
      ]),
      ENTITLED,
    );
    expect(lines).toEqual([
      '◆ sonar stats · last 30 days',
      '',
      'Secrets        167 scans    →  25 unique secrets detected',
      'Vortex         203 analyses → 340 issues found',
      'Dependencies    31 scans    →  11 newly introduced risks',
    ]);
  });

  it('shows zero rows for analyzers without activity and singular units for one', () => {
    const lines = noteLines(
      summaryWith([{ analyzer: 'sonar-secrets', runs: 1, findings: 1 }]),
      ENTITLED,
    );
    expect(lines.slice(2)).toEqual([
      'Secrets        1 scan     → 1 unique secret detected',
      'Vortex         0 analyses → 0 issues found',
      'Dependencies   0 scans    → 0 newly introduced risks',
    ]);
  });

  it('formats counts with thousands separators and keeps columns aligned', () => {
    const lines = noteLines(
      summaryWith([
        { analyzer: 'sonar-secrets', runs: 1234, findings: 12 },
        { analyzer: 'sqaa', runs: 12, findings: 1_234_567 },
        { analyzer: 'sca-scanner-cli', runs: 1, findings: 1000 },
      ]),
      ENTITLED,
    );
    const rows = lines.slice(2);
    expect(rows).toEqual([
      'Secrets        1,234 scans    →        12 unique secrets detected',
      'Vortex            12 analyses → 1,234,567 issues found',
      'Dependencies       1 scan     →     1,000 newly introduced risks',
    ]);
    expect(new Set(rows.map((row) => row.indexOf('→'))).size).toBe(1);
    const findingsEnds = rows.map((row) => /→ +[\d,]+/.exec(row)?.[0].length);
    expect(new Set(findingsEnds).size).toBe(1);
  });

  it('pluralizes on the raw count, singular at 1 and plural at 1,000', () => {
    const lines = noteLines(
      summaryWith([{ analyzer: 'sonar-secrets', runs: 1, findings: 1000 }]),
      ENTITLED,
    );
    expect(lines[2]).toContain('1 scan ');
    expect(lines[2]).toContain('1,000 unique secrets detected');
    const singular = noteLines(
      summaryWith([{ analyzer: 'sonar-secrets', runs: 1000, findings: 1 }]),
      ENTITLED,
    );
    expect(singular[2]).toContain('1,000 scans');
    expect(singular[2]).toContain('1 unique secret detected');
  });

  it('replaces unavailable analyzers with a placeholder and a Vortex link', () => {
    const lines = noteLines(summaryWith([]), { vortex: 'not_entitled', sca: 'not_enabled' });
    expect(lines.slice(2, 5)).toEqual([
      'Secrets        0 scans → 0 unique secrets detected',
      'Vortex         not available on this plan',
      'Dependencies   not enabled for this organization',
    ]);
    const link = lines.find((line) => line.includes('Learn more:'));
    expect(link).toContain(VORTEX_PRODUCT_URL);
    // console.note truncates lines wider than 75 columns at an 80-column terminal
    expect(link?.length).toBeLessThanOrEqual(NOTE_MAX_LINE_AT_80_COLUMNS);
  });

  it('keeps rows aligned when counts grow to four and six digits', () => {
    const lines = noteLines(
      summaryWith([
        { analyzer: 'sonar-secrets', runs: 1234, findings: 7 },
        { analyzer: 'sqaa', runs: 12, findings: 123456 },
        { analyzer: 'sca-scanner-cli', runs: 5, findings: 1000 },
      ]),
      ENTITLED,
    );
    expect(lines.slice(2)).toEqual([
      'Secrets        1,234 scans    →       7 unique secrets detected',
      'Vortex            12 analyses → 123,456 issues found',
      'Dependencies       5 scans    →   1,000 newly introduced risks',
    ]);
  });

  it('replaces only Vortex when it is not entitled and links to it', () => {
    const lines = noteLines(summaryWith([{ analyzer: 'sonar-secrets', runs: 2, findings: 1 }]), {
      vortex: 'not_entitled',
      sca: 'enabled',
    });
    expect(lines.slice(2, 5)).toEqual([
      'Secrets        2 scans → 1 unique secret detected',
      'Vortex         not available on this plan',
      'Dependencies   0 scans → 0 newly introduced risks',
    ]);
    expect(lines.some((line) => line.includes('Learn more:'))).toBe(true);
  });

  it('replaces only Dependencies when scanning is not enabled and prints no link', () => {
    const lines = noteLines(summaryWith([{ analyzer: 'sonar-secrets', runs: 2, findings: 1 }]), {
      vortex: 'enabled',
      sca: 'not_enabled',
    });
    expect(lines.slice(2)).toEqual([
      'Secrets        2 scans    → 1 unique secret detected',
      'Vortex         0 analyses → 0 issues found',
      'Dependencies   not enabled for this organization',
    ]);
  });

  it.each([
    { vortex: 'not_applicable', sca: 'not_applicable' },
    { vortex: 'unknown', sca: 'unknown' },
  ] as StatsEntitlement[])(
    'treats %o as available and shows real rows without a link',
    (entitlement) => {
      const lines = noteLines(
        summaryWith([{ analyzer: 'sqaa', runs: 3, findings: 4 }]),
        entitlement,
      );
      expect(lines.slice(2)).toEqual([
        'Secrets        0 scans    → 0 unique secrets detected',
        'Vortex         3 analyses → 4 issues found',
        'Dependencies   0 scans    → 0 newly introduced risks',
      ]);
    },
  );

  it('hides recorded ledger counts for an unavailable analyzer', () => {
    const lines = noteLines(
      summaryWith([
        { analyzer: 'sqaa', runs: 9, findings: 8 },
        { analyzer: 'sca-scanner-cli', runs: 7, findings: 6 },
      ]),
      { vortex: 'not_entitled', sca: 'not_enabled' },
    );
    const text = lines.join('\n');
    expect(text).not.toContain('9 analyses');
    expect(text).not.toContain('7 scans');
  });

  it('prints the empty state without a box when nothing is recorded', () => {
    const console = new FakeConsole();
    renderTextSummary({ hasHistory: false }, console);
    expect(console.calls.some((call) => call.method === 'note')).toBe(false);
  });
});
