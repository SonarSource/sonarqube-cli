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

import { CLI_COMMAND_NAME, VORTEX_PRODUCT_URL } from '@/core/config-constants.ts';
import { SCA_ANALYZER, UNIDENTIFIED_AGENT } from '@/core/stats/stats-constants.ts';
import type {
  StatsAnalyzerTotal,
  StatsStopPoint,
  StatsTopRule,
} from '@/core/stats/stats-queries.ts';
import type { StatsAnalyzer } from '@/core/stats/store.ts';
import { bold, dim, softBlue } from '@/core/ui/colors.ts';
import type { Console } from '@/core/ui/console.ts';
import { columnFormatting } from '@/core/ui/formatter/column-formatting.ts';

import {
  type BarListRow,
  BASE_COLUMN_GAP_WIDTH,
  computeAlignedTotalsLayout,
  renderBarList,
  sparkline,
} from './text-report-helpers.ts';
import {
  type PopulatedStatsViewModel,
  type StatsAgentRow,
  type StatsAgentsViewModel,
  type StatsAnalyzersViewModel,
  type StatsCallerCommandsViewModel,
  type StatsMetric,
  type StatsMetricRow,
  type StatsStoppedViewModel,
  type StatsTriggersViewModel,
  type StatsViewModel,
} from './view-model.ts';

export interface StatsTextOptions {
  /** Show the full view: every ranked rule, the By day chart and the scanner, command and trigger sections, without the hint for the full view. */
  full?: boolean;
}

export const SHORT_VIEW_TOP_RULES_ROWS = 3;

const ROW_INDENT = '    ';

export function renderTextSummary(
  viewModel: StatsViewModel,
  console: Console,
  options: StatsTextOptions = {},
): void {
  if (!viewModel.hasHistory) {
    printEmptyState(console);
    return;
  }

  const full = options.full === true;
  const { analyzers, stopped, agents, callerCommands, topRules, triggers } = viewModel;
  printSummaryBox(viewModel, console);
  if (stopped) {
    printStoppedSection(stopped, console);
  }
  if (topRules) {
    printTopRulesSection(full ? topRules : topRules.slice(0, SHORT_VIEW_TOP_RULES_ROWS), console);
  }
  if (full) {
    printByDaySection(viewModel, console);
    printSinceInstalledSection(viewModel, console);
  }
  if (full && agents) {
    printRunsBySourceSection(agents, console);
  }
  if (full && analyzers) {
    printAnalyzerBreakdownSection(analyzers, console);
  }
  if (full && callerCommands) {
    printCallerCommandSection(callerCommands, console);
  }
  if (full && triggers) {
    printTriggerLine(triggers, console);
  }
  printNextStepHints(console, full);
}

const LIST_ISSUES_COMMAND = `${CLI_COMMAND_NAME} list issues`;
const FULL_VIEW_COMMAND = `${CLI_COMMAND_NAME} stats --full`;

function formatHint(label: string, value: string): string {
  return `${dim(label)} ${softBlue(value)}`;
}

function printNextStepHints(console: Console, full: boolean): void {
  console.blank();
  console.print(`  ${formatHint('→ See open issues in this project:', LIST_ISSUES_COMMAND)}`);
  if (!full) {
    console.print(`  ${formatHint('→ More detail:', FULL_VIEW_COMMAND)}`);
  }
}

type Plural = readonly [singular: string, plural: string];

interface SummaryAnalyzer {
  analyzer: StatsAnalyzer;
  label: string;
  runs: Plural;
  outcome: Plural;
}

// Fixed order keeps rows stable when an analyzer has no runs in the window.
const SUMMARY_ANALYZERS: readonly SummaryAnalyzer[] = [
  {
    analyzer: 'sonar-secrets',
    label: 'Secrets',
    runs: ['scan', 'scans'],
    outcome: ['unique secret detected', 'unique secrets detected'],
  },
  {
    analyzer: 'sqaa',
    label: 'Vortex',
    runs: ['analysis', 'analyses'],
    outcome: ['issue found', 'issues found'],
  },
  {
    analyzer: SCA_ANALYZER,
    label: 'Dependencies',
    runs: ['scan', 'scans'],
    outcome: ['newly introduced risk', 'newly introduced risks'],
  },
];

const SUMMARY_COLUMN_GAP = '   ';
const NO_ACTIVITY = { runs: 0, findings: 0 };

type SummaryCounts = Pick<StatsAnalyzerTotal, 'runs' | 'findings'>;

function unavailableMessage(
  entry: SummaryAnalyzer,
  entitlement: PopulatedStatsViewModel['entitlement'],
): string | null {
  if (entry.analyzer === 'sqaa' && entitlement.vortex === 'not_entitled') {
    return 'not available on this plan';
  }
  if (entry.analyzer === SCA_ANALYZER && entitlement.sca === 'not_enabled') {
    return 'not enabled for this organization';
  }
  return null;
}

function placeholderMessage(
  entry: SummaryAnalyzer,
  model: PopulatedStatsViewModel,
  counts: SummaryCounts,
): string | null {
  const unavailable = unavailableMessage(entry, model.entitlement);
  if (unavailable) {
    return unavailable;
  }
  return counts.runs === 0 ? `no data in the last ${model.window.days} days` : null;
}

function printSummaryBox(model: PopulatedStatsViewModel, console: Console): void {
  const { window, entitlement, analyzers } = model;
  const countsOf = (entry: SummaryAnalyzer): SummaryCounts =>
    analyzers?.rows.find((row) => row.analyzer === entry.analyzer) ?? NO_ACTIVITY;
  const placeholderOf = (entry: SummaryAnalyzer): string | null =>
    placeholderMessage(entry, model, countsOf(entry));
  const available = SUMMARY_ANALYZERS.filter((entry) => !placeholderOf(entry));
  const [labelWidth] = columnFormatting([SUMMARY_ANALYZERS.map((entry) => entry.label)]);
  const [runsWidth] = columnFormatting([
    available.map((entry) => formatCount(countsOf(entry).runs)),
  ]);
  const [findingsWidth] = columnFormatting([
    available.map((entry) => formatCount(countsOf(entry).findings)),
  ]);
  const [unitWidth] = columnFormatting([
    available.map((entry) => pluralize(countsOf(entry).runs, entry.runs)),
  ]);

  const lines = SUMMARY_ANALYZERS.map((entry) => {
    const label = entry.label.padEnd(labelWidth) + SUMMARY_COLUMN_GAP;
    const placeholder = placeholderOf(entry);
    if (placeholder) {
      return label + dim(placeholder);
    }
    const { runs, findings } = countsOf(entry);
    const unit = pluralize(runs, entry.runs).padEnd(unitWidth);
    return `${label}${formatCount(runs).padStart(runsWidth)} ${unit} → ${formatCount(findings).padStart(findingsWidth)} ${pluralize(findings, entry.outcome)}`;
  });
  if (entitlement.vortex === 'not_entitled') {
    lines.push('', formatHint('→ Learn more:', VORTEX_PRODUCT_URL));
  }

  console.note([bold(`◆ sonar stats · last ${window.days} days`), '', ...lines]);
}

function formatCount(count: number): string {
  return count.toLocaleString('en-US');
}

function pluralize(count: number, [singular, plural]: Plural): string {
  return count === 1 ? singular : plural;
}

function printEmptyState(console: Console): void {
  console.print(`${bold('◆ sonar stats')} ${dim('· nothing recorded yet · this machine')}`);
  console.blank();
  console.print(dim('  stats shows what the CLI catches while you work.'));
  console.print(dim('  Install the hooks and it starts counting from your next commit.'));
  console.blank();
  console.print(`  ${formatHint('→ Install them:', 'sonar integrate')}`);
}

const ANALYZER_DISPLAY_LABELS: Partial<Record<string, string>> = {
  'sonar-secrets': 'secrets',
  sqaa: 'vortex analysis',
  'sca-scanner-cli': 'dependency risks',
};

function analyzerDisplayLabel(analyzer: string): string {
  return ANALYZER_DISPLAY_LABELS[analyzer] ?? analyzer;
}

function printAnalyzerBreakdownSection(analyzers: StatsAnalyzersViewModel, console: Console): void {
  const rows = analyzers.rows.map(toAnalyzerRunsRow);
  printRunsSection('Analyses run by scanner', analyzers.totalRuns, rows, console);
}

function toAnalyzerRunsRow({ analyzer, runs }: StatsAnalyzerTotal): RunsRow {
  return { label: analyzerDisplayLabel(analyzer), runs };
}

// Partial so a stop point added to the ledger before its label falls back to the raw key.
const STOP_POINT_LABELS: Partial<Record<StatsStopPoint, string>> = {
  commit: 'at commit',
  prompt: 'at a prompt',
  'file-read': 'at a file read',
  push: 'at push',
};

const STOPPED_NOTE = 'a block can stop more than one secret';

function printStoppedSection(stopped: StatsStoppedViewModel, console: Console): void {
  const { total, entries, topSecretTypes } = stopped;
  const rows = entries.map((entry) => ({
    label: STOP_POINT_LABELS[entry.point] ?? entry.point,
    count: entry.count,
  }));

  console.blank();
  for (const line of renderBarList(rows, total, { title: 'Secrets blocked', note: STOPPED_NOTE })) {
    console.print(line);
  }

  if (topSecretTypes.length > 0) {
    const line = topSecretTypes.map((t) => `${t.count} ${t.label}`).join(' · ');
    console.print(`    ${line}`);
  }
}

const NOT_DETECTED_LABEL = 'not detected';
const RUNS_BY_SOURCE_NOTE = 'runs · all time';

function sourceDisplayLabel(agent: string): string {
  return agent === UNIDENTIFIED_AGENT ? NOT_DETECTED_LABEL : agent;
}

function toSourceRow({ agent, runs, runsSharePercent }: StatsAgentRow): BarListRow {
  return { label: sourceDisplayLabel(agent), count: runs, percent: runsSharePercent };
}

function printRunsBySourceSection(agents: StatsAgentsViewModel, console: Console): void {
  const rows = agents.rows.map(toSourceRow);

  console.blank();
  const heading = { title: 'Runs by source', note: RUNS_BY_SOURCE_NOTE };
  for (const line of renderBarList(rows, agents.totalRuns, heading, { percent: true })) {
    console.print(line);
  }
}

function printCallerCommandSection(
  callerCommands: StatsCallerCommandsViewModel,
  console: Console,
): void {
  const rows = callerCommands.rows.map((row) => ({ label: row.command, runs: row.runs }));
  printRunsSection('Runs by command', callerCommands.total, rows, console);
}

interface RunsRow {
  label: string;
  runs: number;
}

function printRunsSection(
  heading: string,
  totalRuns: number,
  rows: RunsRow[],
  console: Console,
): void {
  const [labelWidth] = columnFormatting([[...rows.map((row) => row.label)]]);
  const [runsWidth] = columnFormatting([[...rows.map((row) => formatCount(row.runs))]]);
  const naturalRowEndColumn = 4 + labelWidth + BASE_COLUMN_GAP_WIDTH + runsWidth;
  const { headingLine, rowGap } = computeAlignedTotalsLayout(
    heading,
    totalRuns,
    naturalRowEndColumn,
  );

  console.blank();
  console.print(headingLine);
  for (const row of rows) {
    console.print(
      `    ${row.label.padEnd(labelWidth)}${rowGap}${formatCount(row.runs).padStart(runsWidth)}`,
    );
  }
}

const TOP_RULES_FOUND_HEADER = 'found';
const TOP_RULES_RULE_HEADER = 'rule';
const TOP_RULES_EXAMPLE_HEADER = 'example';
const MIN_EXAMPLE_WIDTH = 20;

function printTopRulesSection(shown: StatsTopRule[], console: Console): void {
  if (shown.length === 0) return;
  const foundCells = shown.map((rule) => formatCount(rule.count));
  const ruleCells = shown.map((rule) => rule.ruleKey);
  const [foundWidth, ruleWidth] = columnFormatting([
    [TOP_RULES_FOUND_HEADER, ...foundCells],
    [TOP_RULES_RULE_HEADER, ...ruleCells],
  ]);
  const prefixWidth =
    ROW_INDENT.length + foundWidth + BASE_COLUMN_GAP_WIDTH + ruleWidth + BASE_COLUMN_GAP_WIDTH;
  const exampleWidth = Math.max(MIN_EXAMPLE_WIDTH, console.width() - prefixWidth);
  const continuationIndent = ' '.repeat(prefixWidth);
  const gap = ' '.repeat(BASE_COLUMN_GAP_WIDTH);

  console.blank();
  console.print(bold('Rules you keep hitting · found by Vortex'));
  console.print(
    dim(
      `${ROW_INDENT}${TOP_RULES_FOUND_HEADER.padStart(foundWidth)}${gap}${TOP_RULES_RULE_HEADER.padEnd(ruleWidth)}${gap}${TOP_RULES_EXAMPLE_HEADER}`,
    ),
  );
  shown.forEach((rule, i) => {
    const [first, ...rest] = Bun.wrapAnsi(rule.message ?? '', exampleWidth, { hard: true }).split(
      '\n',
    );
    console.print(
      `${ROW_INDENT}${foundCells[i].padStart(foundWidth)}${gap}${ruleCells[i].padEnd(ruleWidth)}${gap}${first}`.trimEnd(),
    );
    for (const line of rest) {
      console.print(`${continuationIndent}${line}`);
    }
  });
}

const BY_DAY_ROWS: readonly { metric: StatsMetric; label: string }[] = [
  { metric: 'secrets-detected', label: 'secrets detected' },
  { metric: 'vortex-issues-found', label: 'Vortex issues found' },
  { metric: 'dependency-risks', label: 'dependency risks' },
];

const SINCE_INSTALLED_TOTALS: readonly { metric: StatsMetric; unit: Plural }[] = [
  { metric: 'secrets-detected', unit: ['secret detected', 'secrets detected'] },
  { metric: 'vortex-issues-found', unit: ['code issue', 'code issues'] },
  { metric: 'dependency-risks', unit: ['dependency risk', 'dependency risks'] },
];

const ISO_DATE_LENGTH = 'YYYY-MM-DD'.length;

function metricRow(
  model: PopulatedStatsViewModel,
  metric: StatsMetric,
): StatsMetricRow | undefined {
  return model.metrics.find((row) => row.metric === metric);
}

// Daily buckets are UTC, so the first-run date is too.
function printSinceInstalledSection(model: PopulatedStatsViewModel, console: Console): void {
  if (model.firstSeenMs === null) return;
  const totals = SINCE_INSTALLED_TOTALS.map(({ metric, unit }) => ({
    count: metricRow(model, metric)?.allTimeValue ?? 0,
    unit,
  }));
  // Zero totals would only restate that nothing was found.
  if (totals.every(({ count }) => count === 0)) return;
  const firstSeenDate = new Date(model.firstSeenMs).toISOString().slice(0, ISO_DATE_LENGTH);
  const note = dim(` · ${firstSeenDate}`);
  const line = totals
    .map(({ count, unit }) => `${formatCount(count)} ${pluralize(count, unit)}`)
    .join('  ·  ');

  console.blank();
  console.print(`${bold('Since you installed')}${note}`);
  console.print(`${ROW_INDENT}${line}`);
}

function printByDaySection(model: PopulatedStatsViewModel, console: Console): void {
  const { days } = model.window;
  const rows = BY_DAY_ROWS.map(({ metric, label }) => ({
    label,
    values: (metricRow(model, metric)?.daily ?? []).map((day) => day.value),
  }));
  if (rows.every((row) => row.values.every((value) => value === 0))) return;
  const [labelWidth] = columnFormatting([rows.map((row) => row.label)]);
  const gap = ' '.repeat(BASE_COLUMN_GAP_WIDTH);

  console.blank();
  const note = dim(` · last ${days} days, one bar per day`);
  console.print(`${bold('By day')}${note}`);
  for (const { label, values } of rows) {
    console.print(`${ROW_INDENT}${label.padEnd(labelWidth)}${gap}${sparkline(values, days)}`);
  }
}

function printTriggerLine(triggers: StatsTriggersViewModel, console: Console): void {
  console.blank();
  console.print(
    `    ${triggers.hooksPercent}% ran from hooks  ·  ${triggers.manualPercent}% ran directly`,
  );
}
