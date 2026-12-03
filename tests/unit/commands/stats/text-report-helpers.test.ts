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
  bar,
  computeAlignedTotalsLayout,
  renderBarList,
  sparkline,
} from '@/commands/stats/text-report-helpers.ts';
import { bold, dim, softBlue } from '@/core/ui/colors.ts';

describe('stats rendering helpers', () => {
  it.each([-100, 0, 50, 100, 200])('clamps and rounds bar percent %s', (percent) => {
    const expected = percent <= 0 ? [0, 18] : percent >= 100 ? [18, 0] : [9, 9];
    expect(bar(percent)).toBe(softBlue('▓'.repeat(expected[0])) + dim('░'.repeat(expected[1])));
  });
  it('aligns totals to natural rows or extends them for a long heading', () => {
    expect(computeAlignedTotalsLayout('Runs', 1234, 15)).toEqual({
      headingLine: `${bold('Runs')}      1,234 total`,
      rowGap: '   ',
    });
    expect(computeAlignedTotalsLayout('Analyses run by scanner', 1, 8)).toEqual({
      headingLine: `${bold('Analyses run by scanner')}  1 total`,
      rowGap: ' '.repeat(21),
    });
  });

  describe('renderBarList', () => {
    const firstChars = (lines: string[]) => lines.map((line) => line.trim()[0]);

    it('sorts rows by count, highest first', () => {
      const lines = renderBarList(
        [
          { label: 'a', count: 1 },
          { label: 'b', count: 5 },
          { label: 'c', count: 3 },
        ],
        9,
      );
      expect(firstChars(lines)).toEqual(['b', 'c', 'a']);
    });

    it('keeps input order for equal counts', () => {
      const lines = renderBarList(
        [
          { label: 'x', count: 2 },
          { label: 'y', count: 2 },
          { label: 'z', count: 2 },
        ],
        6,
      );
      expect(firstChars(lines)).toEqual(['x', 'y', 'z']);
    });

    it('draws each bar as the row share of the total', () => {
      const [first, second] = renderBarList(
        [
          { label: 'commit', count: 7 },
          { label: 'push', count: 1 },
        ],
        14,
      );
      expect(first).toBe(`    commit   7   ${bar(50)}`);
      expect(second).toBe(`    push     1   ${bar((1 / 14) * 100)}`);
    });

    it('draws empty bars when the total is zero', () => {
      expect(renderBarList([{ label: 'a', count: 0 }], 0)).toEqual([`    a   0   ${bar(0)}`]);
    });

    it('right-aligns counts and pads labels for wide counts', () => {
      const lines = renderBarList(
        [
          { label: 'long label', count: 1200 },
          { label: 's', count: 3 },
        ],
        1203,
      );
      expect(lines[0].startsWith('    long label   1,200   ')).toBe(true);
      expect(lines[1].startsWith('    s                3   ')).toBe(true);
    });

    it('formats the heading total and aligns it with the row counts', () => {
      const [title, first, second] = renderBarList(
        [
          { label: 'a', count: 1_200_000 },
          { label: 'b', count: 34 },
        ],
        1_200_034,
        { title: 'Title', note: 'note' },
      );
      expect(title).toContain('1,200,034   ');
      expect(first.indexOf('1,200,000') + 9).toBe(title.indexOf('1,200,034') + 9);
      expect(second.indexOf('34') + 2).toBe(title.indexOf('1,200,034') + 9);
    });

    it('returns no lines for no rows', () => {
      expect(renderBarList([], 0)).toEqual([]);
    });

    describe('with the percent layout', () => {
      const SOURCES_TOTAL = 1365;
      const sources = [
        { label: 'claude', count: 676, percent: 50 },
        { label: 'cursor', count: 211, percent: 15 },
        { label: 'codex', count: 118, percent: 9 },
        { label: 'not detected', count: 54, percent: 4 },
      ];
      const share = (count: number): number => (count / SOURCES_TOTAL) * 100;

      it('renders label, bar, rounded percent and count, with the heading total over the counts', () => {
        const lines = renderBarList(
          sources,
          SOURCES_TOTAL,
          { title: 'Runs by source', note: 'runs · all time' },
          { percent: true },
        );

        expect(lines).toEqual([
          `${bold('Runs by source')}${' '.repeat(32)}1,365   ${dim('runs · all time')}`,
          `    claude         ${bar(share(676))}   50%     676`,
          `    cursor         ${bar(share(211))}   15%     211`,
          `    codex          ${bar(share(118))}    9%     118`,
          `    not detected   ${bar(share(54))}    4%      54`,
        ]);
      });

      it('aligns the heading total with the row counts and keeps a long title off the total', () => {
        const [title, ...rows] = renderBarList(
          [
            { label: 'a', count: 1_200_000, percent: 100 },
            { label: 'b', count: 34, percent: 0 },
          ],
          1_200_034,
          { title: 'A very long heading title for the list', note: 'note' },
          { percent: true },
        ).map((line) => Bun.stripANSI(line));

        const totalStart = title.indexOf('1,200,034');
        const totalEnd = totalStart + '1,200,034'.length;
        expect(rows.map((row) => row.length)).toEqual([totalEnd, totalEnd]);
        expect(title.slice(0, totalStart)).toMatch(/title for the list {2,}$/);
      });

      it('shows 0% and an empty bar when the total is zero', () => {
        const lines = renderBarList([{ label: 'a', count: 0, percent: 0 }], 0, undefined, {
          percent: true,
        });

        expect(lines).toEqual([`    a   ${bar(0)}    0%   0`]);
      });

      it('prints the percent given on the row instead of computing its own', () => {
        const lines = renderBarList([{ label: 'a', count: 1, percent: 42 }], 1, undefined, {
          percent: true,
        });

        expect(lines).toEqual([`    a   ${bar(100)}   42%   1`]);
      });
    });
  });
});

describe('sparkline', () => {
  const plain = (values: number[], width = values.length): string =>
    Bun.stripANSI(sparkline(values, width));

  it('draws zero as the lowest block and the maximum as the tallest block below the full one', () => {
    expect(plain([0, 10])).toBe('▁▇');
  });

  it('draws every non-zero day above the zero block, even when tiny next to the maximum', () => {
    expect(plain([0, 1, 1000])).toBe('▁▂▇');
  });

  it('rounds the level to the nearest of the six steps, halves up', () => {
    // Levels are round(value * 6 / 12): 0.5 -> 1, 1.5 -> 2, 2.5 -> 3 (halves round up), 6 -> 6.
    expect(plain([1, 3, 5, 12])).toBe('▂▃▄▇');
  });

  it('uses the whole range linearly for a series maximum of 6', () => {
    expect(plain([0, 1, 2, 3, 4, 5, 6])).toBe('▁▂▃▄▅▆▇');
  });

  it('shows a single non-zero day as the tallest block', () => {
    expect(plain([0, 0, 3, 0])).toBe('▁▁▇▁');
  });

  it('shows an all-zero series as zero blocks', () => {
    expect(plain([0, 0, 0])).toBe('▁▁▁');
  });

  it('left-pads a short series with zero days so the newest day stays last', () => {
    expect(plain([5], 4)).toBe('▁▁▁▇');
    expect(plain([], 3)).toBe('▁▁▁');
  });

  it('keeps only the newest days of a long series', () => {
    expect(plain([9, 0, 1, 2], 3)).toBe('▁▄▇');
  });

  it('never draws the full block and never draws a non-zero day as the zero block', () => {
    const rendered = plain([0, 1, 2, 50, 999, 1000]);

    expect(rendered).not.toContain('█');
    expect(rendered).toBe('▁▂▂▂▇▇'.replace('▂▂▂▇▇', '▂▂▂▇▇'));
    expect([...rendered].slice(1).every((glyph) => glyph !== '▁')).toBe(true);
  });

  it('colors the whole bar with the bar color', () => {
    expect(sparkline([0, 4], 2)).toBe(softBlue('▁▇'));
  });
});
