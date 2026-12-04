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
import {
  renderTextSummary,
  SHORT_VIEW_TOP_RULES_ROWS,
  type StatsTextOptions,
} from '@/commands/stats/text-report.ts';
import { buildPopulatedStatsViewModel } from '@/commands/stats/view-model.ts';
import { VORTEX_PRODUCT_URL } from '@/core/config-constants.ts';
import { HOOKS_TRIGGER } from '@/core/stats/stats-constants.ts';
import type { StatsAnalyzerTotal, StatsSummary, StatsTopRule } from '@/core/stats/stats-queries.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';

const ENTITLED: StatsEntitlement = { vortex: 'enabled', sca: 'enabled' };
const NOTE_MAX_LINE_AT_80_COLUMNS = 75;

function summaryWith(analyzers: StatsAnalyzerTotal[]): StatsSummary {
  return {
    sinceMs: 0,
    firstSeenMs: Date.UTC(2026, 0, 1),
    totalRuns: 0,
    totalFindings: 0,
    allTime: {
      totalRuns: 1,
      totalFindings: 0,
      secretsBlockedTotal: 0,
      dependencyRisksTotal: 0,
      secretsDetectedTotal: 0,
      vortexIssuesTotal: 0,
    },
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
    dailySecretsDetected: [],
    dailyVortexIssues: [],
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

  it('shows a no-data placeholder for analyzers without runs in the window and singular units for one', () => {
    const lines = noteLines(
      summaryWith([{ analyzer: 'sonar-secrets', runs: 1, findings: 1 }]),
      ENTITLED,
    );
    expect(lines.slice(2)).toEqual([
      'Secrets        1 scan → 1 unique secret detected',
      'Vortex         no data in the last 30 days',
      'Dependencies   no data in the last 30 days',
    ]);
  });

  it('shows the placeholder on every row when the window has no runs', () => {
    const lines = noteLines(summaryWith([]), ENTITLED);
    expect(lines.slice(2)).toEqual([
      'Secrets        no data in the last 30 days',
      'Vortex         no data in the last 30 days',
      'Dependencies   no data in the last 30 days',
    ]);
  });

  it('shows no placeholder for an analyzer whose runs found nothing', () => {
    const lines = noteLines(
      summaryWith([{ analyzer: 'sonar-secrets', runs: 4, findings: 0 }]),
      ENTITLED,
    );
    expect(lines[2]).toBe('Secrets        4 scans → 0 unique secrets detected');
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
      'Secrets        no data in the last 30 days',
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
    const lines = noteLines(
      summaryWith([
        { analyzer: 'sonar-secrets', runs: 2, findings: 1 },
        { analyzer: 'sca-scanner-cli', runs: 3, findings: 2 },
      ]),
      { vortex: 'not_entitled', sca: 'enabled' },
    );
    expect(lines.slice(2, 5)).toEqual([
      'Secrets        2 scans → 1 unique secret detected',
      'Vortex         not available on this plan',
      'Dependencies   3 scans → 2 newly introduced risks',
    ]);
    expect(lines.some((line) => line.includes('Learn more:'))).toBe(true);
  });

  it('replaces only Dependencies when scanning is not enabled and prints no link', () => {
    const lines = noteLines(
      summaryWith([
        { analyzer: 'sonar-secrets', runs: 2, findings: 1 },
        { analyzer: 'sqaa', runs: 3, findings: 4 },
      ]),
      { vortex: 'enabled', sca: 'not_enabled' },
    );
    expect(lines.slice(2)).toEqual([
      'Secrets        2 scans    → 1 unique secret detected',
      'Vortex         3 analyses → 4 issues found',
      'Dependencies   not enabled for this organization',
    ]);
  });

  it.each<StatsEntitlement>([
    { vortex: 'not_applicable', sca: 'not_applicable' },
    { vortex: 'unsupported', sca: 'check_failed' },
    { vortex: 'check_failed', sca: 'enabled' },
    { vortex: 'over_consumption', sca: 'enabled' },
    { vortex: 'organization_not_accessible', sca: 'enabled' },
  ])('treats %o as available and shows real rows without a link', (entitlement) => {
    const lines = noteLines(
      summaryWith([
        { analyzer: 'sonar-secrets', runs: 2, findings: 1 },
        { analyzer: 'sqaa', runs: 3, findings: 4 },
        { analyzer: 'sca-scanner-cli', runs: 5, findings: 6 },
      ]),
      entitlement,
    );
    expect(lines.slice(2)).toEqual([
      'Secrets        2 scans    → 1 unique secret detected',
      'Vortex         3 analyses → 4 issues found',
      'Dependencies   5 scans    → 6 newly introduced risks',
    ]);
    expect(lines.some((line) => line.includes('Learn more:'))).toBe(false);
  });

  it('mixes numbers, no-data and unavailable rows, sizing columns from the numbers only', () => {
    const lines = noteLines(summaryWith([{ analyzer: 'sonar-secrets', runs: 1234, findings: 5 }]), {
      vortex: 'not_entitled',
      sca: 'enabled',
    });
    expect(lines.slice(2, 5)).toEqual([
      'Secrets        1,234 scans → 5 unique secrets detected',
      'Vortex         not available on this plan',
      'Dependencies   no data in the last 30 days',
    ]);
    expect(lines.some((line) => line.includes('Learn more:'))).toBe(true);
  });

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

describe('stats summary box in the full view', () => {
  function boxOf(summary: StatsSummary, entitlement: StatsEntitlement, full: boolean): string[] {
    const console = new FakeConsole();
    renderTextSummary(buildPopulatedStatsViewModel(summary, entitlement), console, { full });
    const note = console.calls.find((call) => call.method === 'note');
    return (note?.args[0] as string[]).map((line) => Bun.stripANSI(line));
  }

  const NO_RUN_FINDINGS: StatsAnalyzerTotal[] = [
    { analyzer: 'sonar-secrets', runs: 3, findings: 0 },
    { analyzer: 'sqaa', runs: 2, findings: 0 },
  ];

  it.each<{
    name: string;
    analyzers: StatsAnalyzerTotal[];
    entitlement: StatsEntitlement;
    shown: string[];
  }>([
    {
      name: 'a window without runs',
      analyzers: [],
      entitlement: ENTITLED,
      shown: ['no data in the last 30 days'],
    },
    {
      name: 'runs that found nothing',
      analyzers: NO_RUN_FINDINGS,
      entitlement: ENTITLED,
      shown: ['0 unique secrets detected', '0 issues found'],
    },
    {
      name: 'Vortex not entitled',
      analyzers: NO_RUN_FINDINGS,
      entitlement: { vortex: 'not_entitled', sca: 'enabled' },
      shown: ['not available on this plan'],
    },
    {
      name: 'dependency scanning not enabled',
      analyzers: NO_RUN_FINDINGS,
      entitlement: { vortex: 'enabled', sca: 'not_enabled' },
      shown: ['not enabled for this organization'],
    },
    {
      name: 'both unavailable',
      analyzers: NO_RUN_FINDINGS,
      entitlement: { vortex: 'not_entitled', sca: 'not_enabled' },
      shown: ['not available on this plan', 'not enabled for this organization'],
    },
  ])('matches the short view for $name', ({ analyzers, entitlement, shown }) => {
    const summary = summaryWith(analyzers);
    const full = boxOf(summary, entitlement, true);

    expect(full).toEqual(boxOf(summary, entitlement, false));
    for (const text of shown) {
      expect(full.join('\n')).toContain(text);
    }
  });

  it('prints none of the empty full-only sections when runs found nothing', () => {
    const console = new FakeConsole();
    const model = buildPopulatedStatsViewModel(summaryWith(NO_RUN_FINDINGS), ENTITLED);
    renderTextSummary(model, console, { full: true });
    const text = console.calls.map((call) => Bun.stripANSI(JSON.stringify(call.args))).join('\n');

    for (const heading of ['By day', 'Since you installed', 'Runs by source']) {
      expect(text).not.toContain(heading);
    }
  });

  it('shows the unavailable placeholders and the Vortex link when both are unavailable', () => {
    const lines = boxOf(summaryWith([]), { vortex: 'not_entitled', sca: 'not_enabled' }, true);

    expect(lines).toContain('Vortex         not available on this plan');
    expect(lines).toContain('Dependencies   not enabled for this organization');
    expect(lines.at(-1)).toContain(VORTEX_PRODUCT_URL);
  });
});

describe('stats secrets blocked section', () => {
  function stoppedLines(stopped: StatsSummary['stopped']): string[] {
    const console = new FakeConsole();
    const summary = { ...summaryWith([]), stopped };
    renderTextSummary(buildPopulatedStatsViewModel(summary, ENTITLED), console);
    const printed = console.calls.filter((call) => call.method === 'print');
    const lines = printed.map((call) => Bun.stripANSI(call.args[0] as string));
    const start = lines.findIndex((line) => line.startsWith('Secrets blocked'));
    if (start === -1) return [];
    const next = lines.findIndex((line, i) => i > start && !line.startsWith('    '));
    return next === -1 ? lines.slice(start) : lines.slice(start, next);
  }

  it('shows the block total with the note and one bar row per stop point, highest first', () => {
    const lines = stoppedLines([
      { point: 'commit', count: 7 },
      { point: 'prompt', count: 3 },
      { point: 'file-read', count: 3 },
      { point: 'push', count: 1 },
    ]);
    expect(lines).toEqual([
      'Secrets blocked      14   a block can stop more than one secret',
      `    at commit         7   ${'▓'.repeat(9)}${'░'.repeat(9)}`,
      `    at a prompt       3   ${'▓'.repeat(4)}${'░'.repeat(14)}`,
      `    at a file read    3   ${'▓'.repeat(4)}${'░'.repeat(14)}`,
      `    at push           1   ${'▓'.repeat(1)}${'░'.repeat(17)}`,
    ]);
  });

  it.each([
    { name: 'a three-digit total over single-digit rows', counts: [90, 7, 3] },
    { name: 'single-digit rows with a two-digit total', counts: [7, 3, 3, 1] },
    { name: 'four-digit row counts', counts: [1200, 35] },
    { name: 'a comma-formatted total over comma-formatted rows', counts: [1200, 34] },
    { name: 'a seven-digit total', counts: [1_234_567, 1200, 3] },
  ])(
    'aligns the title total with the row counts and the note with the bars for $name',
    ({ counts }) => {
      const points = ['commit', 'file-read', 'prompt', 'push'] as const;
      const stopped = counts.map((count, i) => ({ point: points[i], count }));
      const total = counts.reduce((sum, count) => sum + count, 0);
      const [title, ...rows] = stoppedLines(stopped);
      const countEnd = (line: string, count: number): number => {
        const formatted = count.toLocaleString('en-US');
        const token = new RegExp(`(?<=\\s)${formatted}(?=\\s)`).exec(line);
        return (token?.index ?? -1) + formatted.length;
      };
      const barStart = (line: string): number => line.search(/[▓░]/);

      const titleEnd = countEnd(title, total);
      expect(titleEnd).toBeGreaterThan(0);
      rows.forEach((row, i) => {
        expect(countEnd(row, counts[i])).toBe(titleEnd);
        expect(barStart(row)).toBe(title.indexOf('a block can stop'));
      });
    },
  );

  it('formats the total and row counts with thousands separators', () => {
    const lines = stoppedLines([
      { point: 'commit', count: 1200 },
      { point: 'push', count: 34 },
    ]);
    expect(lines[0]).toBe('Secrets blocked  1,234   a block can stop more than one secret');
    expect(lines[1].startsWith('    at commit    1,200   ')).toBe(true);
    expect(lines[2].startsWith('    at push         34   ')).toBe(true);
  });

  it('orders rows by count even when a later stop point has more blocks', () => {
    const lines = stoppedLines([
      { point: 'commit', count: 1 },
      { point: 'push', count: 4 },
    ]);
    expect(lines.slice(1).map((line) => line.trim().split(/\s{2,}/)[0])).toEqual([
      'at push',
      'at commit',
    ]);
  });

  it('lists rows in the order of the view-model entries, by count then model order for ties', () => {
    const stopped: StatsSummary['stopped'] = [
      { point: 'push', count: 1 },
      { point: 'file-read', count: 3 },
      { point: 'prompt', count: 3 },
      { point: 'commit', count: 7 },
    ];
    const labels = {
      commit: 'at commit',
      prompt: 'at a prompt',
      'file-read': 'at a file read',
      push: 'at push',
    };
    const model = buildPopulatedStatsViewModel({ ...summaryWith([]), stopped }, ENTITLED);
    const expected = [...(model.stopped?.entries ?? [])]
      .sort((a, b) => b.count - a.count)
      .map((entry) => labels[entry.point]);

    const lines = stoppedLines(stopped);

    expect(lines.slice(1).map((line) => line.trim().split(/\s{2,}/)[0])).toEqual(expected);
    expect(expected).toEqual(['at commit', 'at a file read', 'at a prompt', 'at push']);
  });

  it('omits the section when nothing was blocked', () => {
    expect(stoppedLines([])).toEqual([]);
  });
});

describe('stats optional sections', () => {
  function printedText(overrides: Partial<StatsSummary>, full = false): string {
    const console = new FakeConsole();
    const summary = { ...summaryWith([]), ...overrides };
    renderTextSummary(buildPopulatedStatsViewModel(summary, ENTITLED), console, { full });
    return console.calls
      .filter((call) => call.method === 'print')
      .map((call) => Bun.stripANSI(String(call.args[0])))
      .join('\n');
  }

  const FULL_ONLY = true;
  const SHORT_AND_FULL = false;

  it.each<{ heading: string; withData: Partial<StatsSummary>; fullOnly: boolean }>([
    {
      heading: 'Analyses run by scanner',
      withData: { analyzers: [{ analyzer: 'sonar-secrets', runs: 1, findings: 0 }] },
      fullOnly: FULL_ONLY,
    },
    {
      heading: 'Runs by source',
      withData: { agentBreakdown: [{ agent: 'claude', runs: 1, findings: 2 }] },
      fullOnly: FULL_ONLY,
    },
    {
      heading: 'Runs by command',
      withData: { callerCommandBreakdown: [{ command: 'analyze secrets', runs: 1 }] },
      fullOnly: FULL_ONLY,
    },
    {
      heading: 'Rules you keep hitting · found by Vortex',
      withData: { topRules: [{ ruleKey: 'js:S1', count: 1, message: 'A message' }] },
      fullOnly: SHORT_AND_FULL,
    },
    {
      heading: 'ran from hooks',
      withData: { triggers: [{ trigger: HOOKS_TRIGGER, runs: 1 }] },
      fullOnly: FULL_ONLY,
    },
  ])('prints the "$heading" section only when it has data', ({ heading, withData, fullOnly }) => {
    expect(printedText({}, true)).not.toContain(heading);
    expect(printedText(withData, true)).toContain(heading);
    if (fullOnly) {
      expect(printedText(withData)).not.toContain(heading);
    } else {
      expect(printedText(withData)).toContain(heading);
    }
  });

  it('groups digits and right-aligns the counts of the scanner and command rows', () => {
    const text = printedText(
      {
        analyzers: [
          { analyzer: 'sqaa', runs: 12_501, findings: 0 },
          { analyzer: 'sonar-secrets', runs: 1234, findings: 0 },
          { analyzer: 'sca-scanner-cli', runs: 2, findings: 0 },
        ],
        callerCommandBreakdown: [
          { command: 'analyze', runs: 12_345 },
          { command: 'hook', runs: 6 },
        ],
      },
      true,
    );

    expect(text).toMatch(/^ {4}vortex analysis +12,501$/m);
    expect(text).toMatch(/^ {4}secrets +1,234$/m);
    expect(text).toMatch(/^ {4}dependency risks +2$/m);
    expect(text).toMatch(/^ {4}analyze +12,345$/m);
    expect(text).toMatch(/^ {4}hook +6$/m);
    const countEnds = [
      ...text.matchAll(/^ {4}(?:vortex analysis|secrets|dependency risks|analyze|hook) +[\d,]+$/gm),
    ];
    expect(new Set(countEnds.slice(0, 3).map((m) => m[0].length)).size).toBe(1);
    expect(new Set(countEnds.slice(3).map((m) => m[0].length)).size).toBe(1);
  });
});

describe('stats runs by source section', () => {
  const AGENTS = [
    { agent: 'claude', runs: 676, findings: 5 },
    { agent: 'cursor', runs: 211, findings: 9 },
    { agent: 'unidentified', runs: 54, findings: 0 },
  ];

  function printedLines(options: StatsTextOptions): string[] {
    const console = new FakeConsole();
    const summary = {
      ...summaryWith([]),
      totalRuns: 7,
      agentBreakdown: AGENTS,
      agentHitRate: { runsWithFindings: 1, totalRuns: 2 },
    };
    renderTextSummary(buildPopulatedStatsViewModel(summary, ENTITLED), console, options);
    return console.calls
      .filter((call) => call.method === 'print')
      .map((call) => Bun.stripANSI(String(call.args[0])));
  }

  it('shows the all-time run total, the note and one bar row per source, highest first', () => {
    const lines = printedLines({ full: true });
    const start = lines.findIndex((line) => line.startsWith('Runs by source'));

    expect(lines.slice(start, start + 4)).toEqual([
      `Runs by source${' '.repeat(32)}941   runs · all time`,
      `    claude         ${'▓'.repeat(13)}${'░'.repeat(5)}   72%   676`,
      `    cursor         ${'▓'.repeat(4)}${'░'.repeat(14)}   22%   211`,
      `    not detected   ${'▓'.repeat(1)}${'░'.repeat(17)}    6%    54`,
    ]);
  });

  it.each([false, true])(
    'never prints the old "Issues by agent" section, its hit rate or its no-agent note (full: %p)',
    (full) => {
      const text = printedLines({ full }).join('\n');

      expect(text).not.toContain('Issues by agent');
      expect(text).not.toContain('surfaced an issue');
      expect(text).not.toContain('no agent');
    },
  );

  it('leaves the section out of the short view', () => {
    expect(printedLines({}).join('\n')).not.toContain('Runs by source');
  });
});

const TOP_RULE_WIDTH = 70;

function topRulesLines(
  topRules: StatsTopRule[],
  { width = TOP_RULE_WIDTH, ...options }: StatsTextOptions & { width?: number } = {},
): string[] {
  const console = new FakeConsole();
  console.setWidth(width);
  const model = buildPopulatedStatsViewModel({ ...summaryWith([]), topRules }, ENTITLED);
  renderTextSummary(model, console, options);
  const printed = console.calls
    .filter((call) => call.method === 'print')
    .map((call) => Bun.stripANSI(String(call.args[0])));
  const start = printed.indexOf('Rules you keep hitting · found by Vortex');
  if (start === -1) return [];
  const next = printed.findIndex((line, i) => i > start && !line.startsWith('    '));
  return next === -1 ? printed.slice(start) : printed.slice(start, next);
}

describe('stats top rules table', () => {
  it('lists found, rule and example columns', () => {
    const lines = topRulesLines([
      {
        ruleKey: 'S2259',
        count: 67,
        message: 'Null pointers should not be dereferenced',
      },
      {
        ruleKey: 'S2589',
        count: 64,
        message: 'Boolean expressions should not be gratuitous',
      },
    ]);

    expect(lines).toEqual([
      'Rules you keep hitting · found by Vortex',
      '    found   rule    example',
      '       67   S2259   Null pointers should not be dereferenced',
      '       64   S2589   Boolean expressions should not be gratuitous',
    ]);
  });

  it('wraps a long example under the example column', () => {
    const lines = topRulesLines([
      {
        ruleKey: 'S4325',
        count: 61,
        message: 'Redundant casts and non-null assertions should be avoided',
      },
    ]);

    const exampleColumn = lines[1].indexOf('example');
    expect(lines.slice(2)).toEqual([
      '       61   S4325   Redundant casts and non-null assertions should be',
      '                    avoided',
    ]);
    expect(lines[2].indexOf('Redundant')).toBe(exampleColumn);
    expect(lines[3].indexOf('avoided')).toBe(exampleColumn);
  });

  it('right-aligns thousands-formatted counts and widens the rule column to the longest key', () => {
    const lines = topRulesLines([
      { ruleKey: 'S1', count: 12_345, message: 'First' },
      { ruleKey: 'S123456', count: 7, message: 'Second' },
    ]);

    expect(lines.slice(1)).toEqual([
      '     found   rule      example',
      '    12,345   S1        First',
      '         7   S123456   Second',
    ]);
  });

  const fiveRules = [1, 2, 3, 4, 5].map((n) => ({
    ruleKey: `S${n}`,
    count: 100 - n,
    message: `Message ${n}`,
  }));

  it('shows three rows in the short view when five rules exist', () => {
    expect(topRulesLines(fiveRules)).toHaveLength(2 + SHORT_VIEW_TOP_RULES_ROWS);
  });

  it('shows every ranked rule in the full view when five exist', () => {
    expect(topRulesLines(fiveRules, { full: true })).toHaveLength(2 + 5);
  });

  it('shows only the rules it has in the full view when fewer than five exist', () => {
    expect(topRulesLines(fiveRules.slice(0, 4), { full: true })).toHaveLength(2 + 4);
  });

  it('prints an empty example for a rule without a recorded message', () => {
    const lines = topRulesLines([{ ruleKey: 'S1', count: 10, message: null }]);

    expect(lines[2]).toBe('       10   S1');
  });

  it('omits the section when there are no rules', () => {
    expect(topRulesLines([])).toEqual([]);
  });

  describe('console width', () => {
    const longRule = [
      {
        ruleKey: 'S4325',
        count: 61,
        message: 'Redundant casts and non-null assertions should be avoided',
      },
    ];

    it('wraps the example to the width the console reports', () => {
      const lines = topRulesLines(longRule, { width: 50 });

      expect(lines.slice(2)).toEqual([
        '       61   S4325   Redundant casts and non-null',
        '                    assertions should be avoided',
      ]);
      expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(50);
    });

    it('keeps the example on one line when the console is wide enough', () => {
      expect(topRulesLines(longRule, { width: 120 }).slice(2)).toEqual([
        '       61   S4325   Redundant casts and non-null assertions should be avoided',
      ]);
    });
  });
});

describe('stats next-step hints', () => {
  function printedCalls(options?: { full?: boolean }): string[] {
    const console = new FakeConsole();
    const summary = summaryWith([{ analyzer: 'sqaa', runs: 2, findings: 1 }]);
    renderTextSummary(buildPopulatedStatsViewModel(summary, ENTITLED), console, options);
    return console.calls
      .filter((call) => call.method === 'print')
      .map((call) => call.args[0] as string);
  }

  it('ends the short view with the list-issues hint and the full-view hint, in that order', () => {
    expect(
      printedCalls()
        .slice(-2)
        .map((line) => Bun.stripANSI(line)),
    ).toEqual([
      '  → See open issues in this project: sonar list issues',
      '  → More detail: sonar stats --full',
    ]);
  });

  it('ends the full view with the list-issues hint only', () => {
    const lines = printedCalls({ full: true }).map((line) => Bun.stripANSI(line));
    expect(lines.at(-1)).toBe('  → See open issues in this project: sonar list issues');
    expect(lines.join('\n')).not.toContain('More detail');
  });

  it('prints no hints in the empty state', () => {
    const console = new FakeConsole();
    renderTextSummary({ hasHistory: false }, console, { full: true });
    const text = console.calls.map((call) => Bun.stripANSI(String(call.args[0]))).join('\n');
    expect(text).not.toContain('sonar list issues');
    expect(text).not.toContain('sonar stats --full');
  });
});

describe('stats section order', () => {
  const SECTION_MARKERS = [
    '◆ sonar stats',
    'Secrets blocked',
    'Rules you keep hitting',
    'By day',
    'Since you installed',
    'Runs by source',
    'Analyses run by scanner',
    'Runs by command',
    'ran from hooks',
    'See open issues in this project',
  ];

  function sectionOrder(full: boolean): string[] {
    const summary: StatsSummary = {
      ...summaryWith([{ analyzer: 'sqaa', runs: 20, findings: 12 }]),
      allTime: { ...summaryWith([]).allTime, vortexIssuesTotal: 12 },
      dailyVortexIssues: [{ dayEpoch: 20_000, count: 12 }],
      stopped: [{ point: 'commit', count: 2 }],
      topRules: [{ ruleKey: 'js:S1', count: 12, message: 'Remove this unused import' }],
      agentBreakdown: [{ agent: 'claude', runs: 20, findings: 12 }],
      callerCommandBreakdown: [{ command: 'analyze', runs: 20 }],
      triggers: [
        { trigger: 'hook', runs: 15 },
        { trigger: 'manual', runs: 5 },
      ],
    };
    const console = new FakeConsole();
    renderTextSummary(buildPopulatedStatsViewModel(summary, ENTITLED), console, { full });
    const text = console.calls.flatMap((call) =>
      ([] as unknown[]).concat(call.args[0]).map((line) => Bun.stripANSI(String(line))),
    );
    return SECTION_MARKERS.filter((marker) => text.some((line) => line.includes(marker))).sort(
      (a, b) =>
        text.findIndex((line) => line.includes(a)) - text.findIndex((line) => line.includes(b)),
    );
  }

  const FULL_ONLY_MARKERS = [
    'By day',
    'Since you installed',
    'Runs by source',
    'Analyses run by scanner',
    'Runs by command',
    'ran from hooks',
  ];

  it('renders every section in the ticket order, then the unlisted ones, then hints, in the full view', () => {
    expect(sectionOrder(true)).toEqual(SECTION_MARKERS);
  });

  it('omits the full-view-only sections from the short view', () => {
    expect(sectionOrder(false)).toEqual(
      SECTION_MARKERS.filter((marker) => !FULL_ONLY_MARKERS.includes(marker)),
    );
  });
});

describe('stats By day chart', () => {
  const TODAY = 20_000;
  const WINDOW_DAYS = 30;

  function dailyOf(counts: readonly number[]): { dayEpoch: number; count: number }[] {
    return counts.map((count, i) => ({ dayEpoch: TODAY - counts.length + 1 + i, count }));
  }

  function printedLines(overrides: Partial<StatsSummary>, options?: StatsTextOptions): string[] {
    const console = new FakeConsole();
    const summary = { ...summaryWith([]), ...overrides };
    renderTextSummary(buildPopulatedStatsViewModel(summary, ENTITLED), console, options);
    return console.calls
      .filter((call) => call.method === 'print')
      .map((call) => Bun.stripANSI(String(call.args[0])));
  }

  function chartLines(overrides: Partial<StatsSummary>, options?: StatsTextOptions): string[] {
    const lines = printedLines(overrides, options);
    const start = lines.indexOf('By day · last 30 days, one bar per day');
    return start === -1 ? [] : lines.slice(start, start + 4);
  }

  const secrets = [0, 1, 0, 4, 2, ...new Array<number>(25).fill(0)];
  const vortex = new Array<number>(WINDOW_DAYS).fill(0).fill(8, 29);
  const sca = new Array<number>(WINDOW_DAYS).fill(0);

  const data: Partial<StatsSummary> = {
    dailySecretsDetected: dailyOf(secrets),
    dailyVortexIssues: dailyOf(vortex),
    dailyDependencyRisks: dailyOf(sca),
  };

  it('prints the heading and the three rows with 30 bars each in the full view', () => {
    expect(chartLines(data, { full: true })).toEqual([
      'By day · last 30 days, one bar per day',
      `    secrets detected      ▁▃▁▇▄${'▁'.repeat(25)}`,
      `    Vortex issues found   ${'▁'.repeat(29)}▇`,
      `    dependency risks      ${'▁'.repeat(30)}`,
    ]);
  });

  it('keeps every row 30 glyphs wide and inside 80 columns', () => {
    const rows = chartLines(data, { full: true }).slice(1);
    expect(rows).toHaveLength(3);

    for (const row of rows) {
      expect(row.length).toBeLessThanOrEqual(80);
      expect(row.slice(-WINDOW_DAYS)).toMatch(/^[▁▂▃▄▅▆▇]{30}$/);
    }
  });

  it('pads a short daily series with empty days on the old side so today stays last', () => {
    const rows = chartLines({ ...data, dailySecretsDetected: dailyOf([2, 4]) }, { full: true });

    expect(rows[1]).toBe(`    secrets detected      ${'▁'.repeat(28)}▄▇`);
  });

  it('keeps a row without activity as a flat baseline while another row has some', () => {
    const rows = chartLines(
      {
        dailySecretsDetected: dailyOf([2]),
        dailyVortexIssues: [],
        dailyDependencyRisks: dailyOf([0, 0]),
      },
      { full: true },
    );

    expect(rows.slice(1).map((row) => row.slice(-WINDOW_DAYS))).toEqual([
      `${'▁'.repeat(29)}▇`,
      '▁'.repeat(30),
      '▁'.repeat(30),
    ]);
  });

  it.each<{ name: string; empty: Partial<StatsSummary> }>([
    {
      name: 'no daily entries',
      empty: { dailySecretsDetected: [], dailyVortexIssues: [], dailyDependencyRisks: [] },
    },
    {
      name: 'only zero-valued daily entries',
      empty: {
        dailySecretsDetected: dailyOf(sca),
        dailyVortexIssues: dailyOf(sca),
        dailyDependencyRisks: dailyOf(sca),
      },
    },
  ])('is not printed in the full view when all three rows have $name', ({ empty }) => {
    const text = printedLines(empty, { full: true }).join('\n');

    expect(text).not.toContain('By day');
    expect(text).not.toContain('secrets detected');
  });

  it('scales each row to its own maximum', () => {
    const rows = chartLines(
      { ...data, dailySecretsDetected: dailyOf([1000]), dailyVortexIssues: dailyOf([1]) },
      { full: true },
    );

    expect(rows[1].endsWith('▇')).toBe(true);
    expect(rows[2].endsWith('▇')).toBe(true);
  });

  it('is absent from the short view', () => {
    expect(printedLines(data).join('\n')).not.toContain('By day');
  });
});

describe('stats Since you installed section', () => {
  type AllTime = Pick<
    StatsSummary['allTime'],
    'secretsDetectedTotal' | 'vortexIssuesTotal' | 'dependencyRisksTotal'
  >;

  function printedLines(overrides: Partial<StatsSummary>, options?: StatsTextOptions): string[] {
    const console = new FakeConsole();
    const summary = { ...summaryWith([]), ...overrides };
    renderTextSummary(buildPopulatedStatsViewModel(summary, ENTITLED), console, options);
    return console.calls
      .filter((call) => call.method === 'print')
      .map((call) => Bun.stripANSI(String(call.args[0])));
  }

  function withAllTime(totals: AllTime, overrides: Partial<StatsSummary> = {}): StatsSummary {
    const base = summaryWith([]);
    return { ...base, allTime: { ...base.allTime, ...totals }, ...overrides };
  }

  function sectionLines(totals: AllTime, overrides: Partial<StatsSummary> = {}): string[] {
    const lines = printedLines(withAllTime(totals, overrides), { full: true });
    const start = lines.findIndex((line) => line.startsWith('Since you installed'));
    return start === -1 ? [] : lines.slice(start, start + 2);
  }

  it('prints the first-run date and the three all-time totals', () => {
    expect(
      sectionLines(
        { secretsDetectedTotal: 75, vortexIssuesTotal: 1057, dependencyRisksTotal: 33 },
        { firstSeenMs: Date.UTC(2026, 5, 10) },
      ),
    ).toEqual([
      'Since you installed · 2026-06-10',
      '    75 secrets detected  ·  1,057 code issues  ·  33 dependency risks',
    ]);
  });

  it('uses the singular unit for a total of one', () => {
    expect(
      sectionLines({ secretsDetectedTotal: 1, vortexIssuesTotal: 1, dependencyRisksTotal: 1 }).at(
        -1,
      ),
    ).toBe('    1 secret detected  ·  1 code issue  ·  1 dependency risk');
  });

  it('is not printed when all three totals are zero', () => {
    expect(
      sectionLines({ secretsDetectedTotal: 0, vortexIssuesTotal: 0, dependencyRisksTotal: 0 }),
    ).toEqual([]);
  });

  it.each<{ name: string; totals: AllTime }>([
    {
      name: 'secrets',
      totals: { secretsDetectedTotal: 1, vortexIssuesTotal: 0, dependencyRisksTotal: 0 },
    },
    {
      name: 'code issues',
      totals: { secretsDetectedTotal: 0, vortexIssuesTotal: 1, dependencyRisksTotal: 0 },
    },
    {
      name: 'dependency risks',
      totals: { secretsDetectedTotal: 0, vortexIssuesTotal: 0, dependencyRisksTotal: 1 },
    },
  ])('is printed, with the zero totals kept, when only $name are non-zero', ({ totals }) => {
    const lines = sectionLines(totals);

    expect(lines[0]).toStartWith('Since you installed');
    expect(lines).toHaveLength(2);
  });

  it('separates thousands in totals of a million or more', () => {
    expect(
      sectionLines({
        secretsDetectedTotal: 1_234_567,
        vortexIssuesTotal: 12_000_000,
        dependencyRisksTotal: 1000,
      }).at(-1),
    ).toBe('    1,234,567 secrets detected  ·  12,000,000 code issues  ·  1,000 dependency risks');
  });

  it('shows all-time totals, not the last 30 days', () => {
    const lines = sectionLines(
      { secretsDetectedTotal: 90, vortexIssuesTotal: 800, dependencyRisksTotal: 40 },
      {
        analyzers: [
          { analyzer: 'sonar-secrets', runs: 2, findings: 3 },
          { analyzer: 'sqaa', runs: 2, findings: 5 },
          { analyzer: 'sca-scanner-cli', runs: 2, findings: 7 },
        ],
        dailySecretsDetected: [{ dayEpoch: 20_000, count: 3 }],
        dailyVortexIssues: [{ dayEpoch: 20_000, count: 5 }],
        dailyDependencyRisks: [{ dayEpoch: 20_000, count: 7 }],
      },
    );

    expect(lines.at(-1)).toBe(
      '    90 secrets detected  ·  800 code issues  ·  40 dependency risks',
    );
  });

  it('is absent from the short view', () => {
    const lines = printedLines(withAllTime({ ...summaryWith([]).allTime }), {});

    expect(lines.join('\n')).not.toContain('Since you installed');
  });

  it('is skipped when no first run is recorded', () => {
    expect(
      sectionLines(
        { secretsDetectedTotal: 5, vortexIssuesTotal: 5, dependencyRisksTotal: 5 },
        { firstSeenMs: null },
      ),
    ).toEqual([]);
  });
});
