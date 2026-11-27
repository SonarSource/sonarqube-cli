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

import { VORTEX_PRODUCT_URL } from '@/core/config-constants.ts';
import { sumBy } from '@/core/stats/stats-aggregation.ts';
import { bold, dim, softBlue } from '@/core/ui/colors.ts';
import type { Console } from '@/core/ui/console.ts';
import { columnFormatting } from '@/core/ui/formatter/column-formatting.ts';

import type { StatsEntitlement } from './entitlement.ts';
import type {
  PopulatedStatsViewModel,
  StatsDailyValue,
  StatsMetric,
  StatsMetricRow,
} from './view-model.ts';

const MAX_SPARKLINE_COLUMNS = 30;
const SPARKLINE_BLOCKS = '▁▂▃▄▅▆▇█';
const SPARKLINE_MAX_LEVEL = SPARKLINE_BLOCKS.length - 2;

export function sparkline(values: readonly number[]): string {
  if (values.length === 0) return '';
  const max = Math.max(...values);
  if (max === 0) return softBlue(SPARKLINE_BLOCKS[0].repeat(values.length));
  const line = values
    .map((v) => SPARKLINE_BLOCKS[Math.round((v / max) * SPARKLINE_MAX_LEVEL)])
    .join('');
  return softBlue(line);
}

export const BAR_WIDTH = 18;
const BAR_FILLED = '▓';
const BAR_EMPTY = '░';
const MAX_PERCENT = 100;

export function bar(percent: number): string {
  const clamped = Math.min(Math.max(percent, 0), MAX_PERCENT);
  const filled = Math.round((clamped / MAX_PERCENT) * BAR_WIDTH);
  return softBlue(BAR_FILLED.repeat(filled)) + dim(BAR_EMPTY.repeat(BAR_WIDTH - filled));
}

const CARD_METRIC_LABELS: Record<StatsMetric, string> = {
  runs: 'Analyses run',
  findings: 'Issues caught',
  'secrets-blocked': 'Secrets blocked',
  'dependency-risks': 'Dependency risks',
};

interface StatsPlaceholderRow {
  label: string;
  message: string;
  ctaUrl?: string;
}

const VORTEX_PLACEHOLDER_ROW: StatsPlaceholderRow = {
  label: 'vortex analysis',
  message: 'not available on this plan',
  ctaUrl: VORTEX_PRODUCT_URL,
};

const DEPENDENCY_RISKS_PLACEHOLDER_ROW: StatsPlaceholderRow = {
  label: 'dependency risks',
  message: 'not enabled for this organization',
};

function resolvePlaceholderRows(entitlement: StatsEntitlement): StatsPlaceholderRow[] {
  const rows: StatsPlaceholderRow[] = [];
  if (entitlement.vortex === 'not_entitled') {
    rows.push(VORTEX_PLACEHOLDER_ROW);
  }
  if (entitlement.sca === 'not_enabled') {
    rows.push(DEPENDENCY_RISKS_PLACEHOLDER_ROW);
  }
  return rows;
}

const PLACEHOLDER_CTA_INDENT = '  ';
const PLACEHOLDER_CTA_ACTION = 'Learn more:';

function formatPlaceholderLines(row: StatsPlaceholderRow, labelWidth: number): string[] {
  const base = `${row.label.padEnd(labelWidth)}  ${dim('-')}  ${dim(row.message)}`;
  if (!row.ctaUrl) return [base];
  const ctaLabel = dim(`→ ${PLACEHOLDER_CTA_ACTION}`);
  return [base, `${PLACEHOLDER_CTA_INDENT}${ctaLabel} ${softBlue(row.ctaUrl)}`];
}

function formatDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

const CARD_COLUMN_GAP = '  ';
const HEADER_COLUMN_GAP_WIDTH = 12;
const ALL_TIME_LABEL = 'all time';
const ALL_HISTORY_SUBTITLE_INDENT = ' '.repeat(16);

interface CardLayout {
  labelWidth: number;
  numberWidth: number;
  bucketDays: number;
  columnsShown: number;
  columnLabel: string;
}

export function printSummaryCard(model: PopulatedStatsViewModel, console: Console): void {
  const { window, entitlement } = model;
  const shown = { ...model, metrics: displayedMetrics(model) };
  const placeholderRows = resolvePlaceholderRows(entitlement);
  const layout = resolveCardLayout(shown.metrics, placeholderRows);
  const headerAndMetricLines =
    window.since === 'all'
      ? allHistoryCardLines(shown, layout)
      : windowedCardLines(window.days, shown, layout);

  console.note([
    ...headerAndMetricLines,
    ...placeholderRows.flatMap((row) => formatPlaceholderLines(row, layout.labelWidth)),
  ]);
}

function displayedMetrics(model: PopulatedStatsViewModel): StatsMetricRow[] {
  return model.entitlement.sca === 'not_enabled'
    ? model.metrics.filter((row) => row.metric !== 'dependency-risks')
    : model.metrics;
}

function resolveCardLayout(
  metrics: readonly StatsMetricRow[],
  placeholderRows: readonly StatsPlaceholderRow[],
): CardLayout {
  const labels = [...metrics.map(metricLabel), ...placeholderRows.map((row) => row.label)];
  const [labelWidth] = columnFormatting([labels]);
  const [numberWidth] = columnFormatting([metrics.map((row) => String(row.windowValue))]);
  const dayCount = Math.max(...metrics.map(dayCountOf));
  const bucketDays = resolveBucketDays(dayCount);
  return {
    labelWidth,
    numberWidth,
    bucketDays,
    columnsShown: Math.ceil(dayCount / bucketDays),
    columnLabel: formatColumnLabel(bucketDays),
  };
}

function dayCountOf(row: StatsMetricRow): number {
  return row.daily.length;
}

function resolveBucketDays(totalDays: number): number {
  return Math.max(1, Math.ceil(totalDays / MAX_SPARKLINE_COLUMNS));
}

function downsampleSum(values: readonly number[], bucketDays: number): number[] {
  const buckets: number[] = [];
  for (let start = 0; start < values.length; start += bucketDays) {
    buckets.push(sumBy(values.slice(start, start + bucketDays), identity));
  }
  return buckets;
}

function identity(value: number): number {
  return value;
}

function dailyValueOf(day: StatsDailyValue): number {
  return day.value;
}

function formatColumnLabel(bucketDays: number): string {
  return bucketDays === 1 ? 'day' : `${bucketDays} days`;
}

function metricLabel(row: StatsMetricRow): string {
  return CARD_METRIC_LABELS[row.metric];
}

function cardTitle(firstSeenMs: number | null): string {
  return firstSeenMs === null
    ? '◆ sonar stats'
    : `◆ sonar stats · since ${formatDate(firstSeenMs)}`;
}

function formatMetricPrefix(row: StatsMetricRow, layout: CardLayout): string {
  const label = metricLabel(row).padEnd(layout.labelWidth);
  const value = String(row.windowValue).padStart(layout.numberWidth);
  const series = downsampleSum(row.daily.map(dailyValueOf), layout.bucketDays);
  return `${label}${CARD_COLUMN_GAP}${value}${CARD_COLUMN_GAP}${sparkline(series)}`;
}

function allHistoryCardLines(model: PopulatedStatsViewModel, layout: CardLayout): string[] {
  return [
    cardTitle(model.firstSeenMs),
    `${ALL_HISTORY_SUBTITLE_INDENT}one column per ${layout.columnLabel}`,
    '',
    ...model.metrics.map((row) => formatMetricPrefix(row, layout)),
  ];
}

function windowedCardLines(
  days: number,
  model: PopulatedStatsViewModel,
  layout: CardLayout,
): string[] {
  const { labelWidth, numberWidth, columnsShown, columnLabel } = layout;
  const { metrics, firstSeenMs } = model;
  const allTimeValues = metrics.map((row) => row.allTimeValue.toLocaleString('en-US'));
  const [allTimeWidth] = columnFormatting([[ALL_TIME_LABEL, ...allTimeValues]]);

  const subtitle = `last ${days} days · one column per ${columnLabel}`;
  const rowPrefixLength =
    labelWidth + CARD_COLUMN_GAP.length + numberWidth + CARD_COLUMN_GAP.length + columnsShown;
  const subtitlePrefixLength = labelWidth + subtitle.length;
  const allTimeColumnStart =
    Math.max(rowPrefixLength, subtitlePrefixLength) + HEADER_COLUMN_GAP_WIDTH;
  const rowGap = ' '.repeat(allTimeColumnStart - rowPrefixLength);
  const subtitleGap = ' '.repeat(allTimeColumnStart - subtitlePrefixLength);

  function metricLine(row: StatsMetricRow, index: number): string {
    return `${formatMetricPrefix(row, layout)}${rowGap}${allTimeValues[index].padStart(allTimeWidth)}`;
  }

  return [
    cardTitle(firstSeenMs),
    `${' '.repeat(labelWidth)}${subtitle}${subtitleGap}${ALL_TIME_LABEL.padStart(allTimeWidth)}`,
    '',
    ...metrics.map((row, index) => metricLine(row, index)),
  ];
}

const MIN_HEADING_GAP_WIDTH = 2;

export const BASE_COLUMN_GAP_WIDTH = 3;

interface AlignedTotalsLayout {
  headingLine: string;
  rowGap: string;
}

export function computeAlignedTotalsLayout(
  heading: string,
  totalCount: number,
  naturalRowEndColumn: number,
): AlignedTotalsLayout {
  const numberLabel = totalCount.toLocaleString('en-US');
  const desiredRowEndColumn = Math.max(
    naturalRowEndColumn,
    heading.length + MIN_HEADING_GAP_WIDTH + numberLabel.length,
  );
  const headingGapWidth = desiredRowEndColumn - heading.length - numberLabel.length;
  const rowGapWidth = BASE_COLUMN_GAP_WIDTH + (desiredRowEndColumn - naturalRowEndColumn);
  return {
    headingLine: `${bold(heading)}${' '.repeat(headingGapWidth)}${numberLabel} total`,
    rowGap: ' '.repeat(rowGapWidth),
  };
}
