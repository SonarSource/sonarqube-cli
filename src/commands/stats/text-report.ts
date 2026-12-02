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
  bar,
  BAR_WIDTH,
  BASE_COLUMN_GAP_WIDTH,
  computeAlignedTotalsLayout,
  renderBarList,
} from './text-report-helpers.ts';
import {
  type PopulatedStatsViewModel,
  type StatsAgentsViewModel,
  type StatsAnalyzersViewModel,
  type StatsCallerCommandsViewModel,
  type StatsStoppedViewModel,
  type StatsTriggersViewModel,
  type StatsViewModel,
} from './view-model.ts';

export interface StatsTextOptions {
  /** Show the full view: the extra top-rules rows and no hint for the full view. */
  full?: boolean;
  /** Rule rows shown in the top-rules table; defaults from the view. */
  topRulesRows?: number;
}

export const SHORT_VIEW_TOP_RULES_ROWS = 3;
// Must not exceed the ranking cap (TOP_RULES_LIMIT) in the stats aggregation.
export const FULL_VIEW_TOP_RULES_ROWS = 5;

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
    const rows =
      options.topRulesRows ?? (full ? FULL_VIEW_TOP_RULES_ROWS : SHORT_VIEW_TOP_RULES_ROWS);
    printTopRulesSection(topRules, rows, console);
  }
  if (analyzers) {
    printAnalyzerBreakdownSection(analyzers, console);
  }
  if (agents) {
    printAgentBreakdownSection(agents, console);
  }
  if (callerCommands) {
    printCallerCommandSection(callerCommands, console);
  }
  if (triggers) {
    printTriggerLine(triggers, console);
  }
  printNextStepHints(console, full);
}

const LIST_ISSUES_COMMAND = `${CLI_COMMAND_NAME} list issues`;
const FULL_VIEW_COMMAND = `${CLI_COMMAND_NAME} stats --full`;

interface HintStyle {
  label: (text: string) => string;
  command: (text: string) => string;
}

const DEFAULT_HINT_STYLE: HintStyle = { label: dim, command: softBlue };

// Style is injectable because colors are disabled off a TTY, so tests could not otherwise see the highlight.
export function formatNextStepHints(
  full: boolean,
  style: HintStyle = DEFAULT_HINT_STYLE,
): string[] {
  const hint = (label: string, command: string): string =>
    `  ${style.label(label)} ${style.command(command)}`;
  const hints = [hint('→ See open issues in this project:', LIST_ISSUES_COMMAND)];
  if (!full) {
    hints.push(hint('→ More detail:', FULL_VIEW_COMMAND));
  }
  return hints;
}

function printNextStepHints(console: Console, full: boolean): void {
  console.blank();
  for (const line of formatNextStepHints(full)) {
    console.print(line);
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
    lines.push('', `${dim('→ Learn more:')} ${softBlue(VORTEX_PRODUCT_URL)}`);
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
  console.print(`  ${dim('→ Install them:')} ${softBlue('sonar integrate')}`);
}

const SHARE_PERCENT_WIDTH = 3;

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

const SHARE_BAR_GAP = '  ';
const NO_AGENT_DISPLAY_LABEL = 'no agent';
const NO_AGENT_EXPLANATION = 'no agent: run manually, via a script, or by an unrecognized agent';

function isUnidentifiedAgent(agent: string): boolean {
  return agent === UNIDENTIFIED_AGENT;
}

function agentDisplayLabel(agent: string): string {
  return isUnidentifiedAgent(agent) ? NO_AGENT_DISPLAY_LABEL : agent;
}

function printAgentBreakdownSection(agents: StatsAgentsViewModel, console: Console): void {
  const { total: totalFindings, rows, hitRate } = agents;
  const hasUnidentified = rows.some((row) => isUnidentifiedAgent(row.agent));

  const [agentWidth] = columnFormatting([[...rows.map((agent) => agentDisplayLabel(agent.agent))]]);
  const [issuesWidth] = columnFormatting([[...rows.map((agent) => String(agent.findings))]]);
  const percentWidth = SHARE_PERCENT_WIDTH + 1;
  const naturalRowEndColumn =
    4 +
    agentWidth +
    BASE_COLUMN_GAP_WIDTH +
    BAR_WIDTH +
    SHARE_BAR_GAP.length +
    percentWidth +
    BASE_COLUMN_GAP_WIDTH +
    issuesWidth;
  const { headingLine, rowGap } = computeAlignedTotalsLayout(
    'Issues by agent',
    totalFindings,
    naturalRowEndColumn,
  );

  console.blank();
  console.print(headingLine);

  for (const agent of rows) {
    const percentCell = `${agent.sharePercent}%`.padStart(percentWidth);
    console.print(
      `    ${agentDisplayLabel(agent.agent).padEnd(agentWidth)}   ${bar(agent.sharePercent)}${SHARE_BAR_GAP}${percentCell}${rowGap}${String(agent.findings).padStart(issuesWidth)}`,
    );
  }

  if (hitRate !== null) {
    console.print(`    ${hitRate.hitPercent}% of all runs surfaced an issue`);
  }

  if (hasUnidentified) {
    console.print(dim(`    ${NO_AGENT_EXPLANATION}`));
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
  const [runsWidth] = columnFormatting([[...rows.map((row) => String(row.runs))]]);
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
      `    ${row.label.padEnd(labelWidth)}${rowGap}${String(row.runs).padStart(runsWidth)}`,
    );
  }
}

const TOP_RULES_FOUND_HEADER = 'found';
const TOP_RULES_RULE_HEADER = 'rule';
const TOP_RULES_EXAMPLE_HEADER = 'example';
const MIN_EXAMPLE_WIDTH = 20;

function printTopRulesSection(
  topRules: StatsTopRule[],
  topRulesRows: number,
  console: Console,
): void {
  const shown = topRulesRows > 0 ? topRules.slice(0, topRulesRows) : [];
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

function printTriggerLine(triggers: StatsTriggersViewModel, console: Console): void {
  console.blank();
  console.print(
    `    ${triggers.hooksPercent}% ran from hooks  ·  ${triggers.manualPercent}% ran directly`,
  );
}
