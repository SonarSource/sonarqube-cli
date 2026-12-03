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

import { bold, dim, softBlue } from '@/core/ui/colors.ts';
import { columnFormatting } from '@/core/ui/formatter/column-formatting.ts';

const BAR_WIDTH = 18;
const BAR_FILLED = '▓';
const BAR_EMPTY = '░';
const MAX_PERCENT = 100;

export function bar(percent: number): string {
  const clamped = Math.min(Math.max(percent, 0), MAX_PERCENT);
  const filled = Math.round((clamped / MAX_PERCENT) * BAR_WIDTH);
  return softBlue(BAR_FILLED.repeat(filled)) + dim(BAR_EMPTY.repeat(BAR_WIDTH - filled));
}

const SPARK_GLYPHS = '▁▂▃▄▅▆▇';
const TOP_SPARK_LEVEL = SPARK_GLYPHS.length - 1;

/**
 * One block glyph per value, scaled to the series' own max: level = round(value / max * 6), but never
 * below 1 for a non-zero value, so zero is the only ▁ and the busiest day is ▇; the full block is avoided
 * because it would touch the row above.
 * Series longer than `width` keep the newest days; shorter ones are left-padded with zero days.
 */
export function sparkline(values: readonly number[], width: number): string {
  const days = [...new Array<number>(Math.max(width - values.length, 0)).fill(0), ...values].slice(
    -width,
  );
  const max = Math.max(...days);
  const level = (value: number): number =>
    value <= 0 ? 0 : Math.max(1, Math.round((value * TOP_SPARK_LEVEL) / max));
  return softBlue(days.map((value) => SPARK_GLYPHS[level(value)]).join(''));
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

export interface BarListRow {
  label: string;
  count: number;
  percent?: number;
}

const BAR_LIST_INDENT = '    ';
const BAR_LIST_COLUMN_GAP = '   ';

function formatCount(count: number): string {
  return count.toLocaleString('en-US');
}

export interface BarListHeading {
  title: string;
  note: string;
}

export interface BarListOptions {
  percent?: boolean;
}

const PERCENT_COLUMN_WIDTH = `${MAX_PERCENT}%`.length;
const PERCENT_BAR_GAP = '  ';

interface BarListWidths {
  labelWidth: number;
  countWidth: number;
}

/**
 * Aligned `label  count  bar` lines, highest count first (ties keep input order); each bar is the row's share of `total`.
 * With `percent`, each line is `label  bar  pct  count` instead, where `pct` is the row's `percent`.
 * With a heading, its line shows `total` right-aligned in the rows' count column. The note starts at the bars' column,
 * or right after `total` with `percent`.
 */
export function renderBarList(
  rows: readonly BarListRow[],
  total: number,
  heading?: BarListHeading,
  { percent = false }: BarListOptions = {},
): string[] {
  const sorted = [...rows].sort((a, b) => b.count - a.count);
  const totalLabel = formatCount(total);
  const [naturalLabelWidth] = columnFormatting([sorted.map((row) => row.label)]);
  const [rowCountWidth] = columnFormatting([sorted.map((row) => formatCount(row.count))]);
  const countWidth = heading ? Math.max(rowCountWidth, totalLabel.length) : rowCountWidth;
  const afterLabelWidth = percent
    ? BAR_LIST_COLUMN_GAP.length +
      BAR_WIDTH +
      PERCENT_BAR_GAP.length +
      PERCENT_COLUMN_WIDTH +
      BAR_LIST_COLUMN_GAP.length +
      countWidth
    : BAR_LIST_COLUMN_GAP.length + countWidth;
  // The count column starts at least two columns after the title so a long title never touches the total.
  const labelWidth = heading
    ? Math.max(
        naturalLabelWidth,
        heading.title.length +
          MIN_HEADING_GAP_WIDTH +
          totalLabel.length -
          BAR_LIST_INDENT.length -
          afterLabelWidth,
      )
    : naturalLabelWidth;
  const lines = sorted.map((row) =>
    renderBarListRow(row, total, { labelWidth, countWidth }, percent),
  );
  if (!heading) {
    return lines;
  }
  const countEnd = BAR_LIST_INDENT.length + labelWidth + afterLabelWidth;
  const titleGap = ' '.repeat(countEnd - heading.title.length - totalLabel.length);
  return [
    `${bold(heading.title)}${titleGap}${totalLabel}${BAR_LIST_COLUMN_GAP}${dim(heading.note)}`,
    ...lines,
  ];
}

function renderBarListRow(
  row: BarListRow,
  total: number,
  { labelWidth, countWidth }: BarListWidths,
  withPercent: boolean,
): string {
  const share = total > 0 ? (row.count / total) * MAX_PERCENT : 0;
  const label = row.label.padEnd(labelWidth);
  const count = formatCount(row.count).padStart(countWidth);
  if (!withPercent) {
    return `${BAR_LIST_INDENT}${label}${BAR_LIST_COLUMN_GAP}${count}${BAR_LIST_COLUMN_GAP}${bar(share)}`;
  }
  const percentCell = `${row.percent ?? 0}%`.padStart(PERCENT_COLUMN_WIDTH);
  return `${BAR_LIST_INDENT}${label}${BAR_LIST_COLUMN_GAP}${bar(share)}${PERCENT_BAR_GAP}${percentCell}${BAR_LIST_COLUMN_GAP}${count}`;
}
