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

export const BAR_WIDTH = 18;
const BAR_FILLED = '▓';
const BAR_EMPTY = '░';
const MAX_PERCENT = 100;

export function bar(percent: number): string {
  const clamped = Math.min(Math.max(percent, 0), MAX_PERCENT);
  const filled = Math.round((clamped / MAX_PERCENT) * BAR_WIDTH);
  return softBlue(BAR_FILLED.repeat(filled)) + dim(BAR_EMPTY.repeat(BAR_WIDTH - filled));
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

/**
 * Aligned `label  count  bar` lines, highest count first (ties keep input order); each bar is the row's share of `total`.
 * With a heading, its line shows `total` right-aligned in the rows' count column and the note starting at the bars' column.
 */
export function renderBarList(
  rows: readonly BarListRow[],
  total: number,
  heading?: BarListHeading,
): string[] {
  const sorted = [...rows].sort((a, b) => b.count - a.count);
  const totalLabel = formatCount(total);
  const [naturalLabelWidth] = columnFormatting([sorted.map((row) => row.label)]);
  const [rowCountWidth] = columnFormatting([sorted.map((row) => formatCount(row.count))]);
  const countWidth = heading ? Math.max(rowCountWidth, totalLabel.length) : rowCountWidth;
  // The count column starts at least two columns after the title so a long title never touches the total.
  const labelWidth = heading
    ? Math.max(
        naturalLabelWidth,
        heading.title.length +
          MIN_HEADING_GAP_WIDTH +
          totalLabel.length -
          BAR_LIST_INDENT.length -
          BAR_LIST_COLUMN_GAP.length -
          countWidth,
      )
    : naturalLabelWidth;
  const lines = sorted.map((row) => {
    const percent = total > 0 ? (row.count / total) * MAX_PERCENT : 0;
    return `${BAR_LIST_INDENT}${row.label.padEnd(labelWidth)}${BAR_LIST_COLUMN_GAP}${formatCount(row.count).padStart(countWidth)}${BAR_LIST_COLUMN_GAP}${bar(percent)}`;
  });
  if (!heading) {
    return lines;
  }
  const countEnd = BAR_LIST_INDENT.length + labelWidth + BAR_LIST_COLUMN_GAP.length + countWidth;
  const titleGap = ' '.repeat(countEnd - heading.title.length - totalLabel.length);
  return [
    `${bold(heading.title)}${titleGap}${totalLabel}${BAR_LIST_COLUMN_GAP}${dim(heading.note)}`,
    ...lines,
  ];
}

const DEFAULT_TERMINAL_WIDTH = 80;

function positiveInteger(value: unknown): number | null {
  const columns = Math.floor(Number(value));
  return Number.isFinite(columns) && columns > 0 ? columns : null;
}

/** Columns of the attached terminal, falling back to 80 when no source reports a usable width. */
export function terminalWidth(): number {
  return (
    positiveInteger(process.env.COLUMNS || undefined) ??
    positiveInteger(process.stdout.columns) ??
    DEFAULT_TERMINAL_WIDTH
  );
}
