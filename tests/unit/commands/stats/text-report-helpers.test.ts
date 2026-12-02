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
  });
});
