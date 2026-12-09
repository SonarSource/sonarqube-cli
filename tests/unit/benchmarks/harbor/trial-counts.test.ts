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
  countStatuses,
  describePassed,
} from '../../../../benchmarks/harbor/report/trial-counts.ts';

const rowsOf = (passed: number, failed: number, errors: number) => [
  ...Array.from({ length: passed }, () => ({ status: 'PASS' as const })),
  ...Array.from({ length: failed }, () => ({ status: 'FAIL' as const })),
  ...Array.from({ length: errors }, () => ({ status: 'ERROR' as const })),
];

describe('countStatuses', () => {
  it('counts each status apart', () => {
    expect(countStatuses(rowsOf(35, 20, 5))).toEqual({ passed: 35, failed: 20, errors: 5 });
  });

  it('counts nothing for no trial', () => {
    expect(countStatuses([])).toEqual({ passed: 0, failed: 0, errors: 0 });
  });
});

describe('describePassed', () => {
  it('leaves the errors out of the trials that were judged', () => {
    expect(describePassed({ passed: 35, failed: 20, errors: 5 }, 'trial')).toBe(
      '35 of 55 trials passed, 5 errors',
    );
  });

  it('does not mention errors when there is none', () => {
    expect(describePassed({ passed: 8, failed: 2, errors: 0 }, 'trial')).toBe(
      '8 of 10 trials passed',
    );
  });

  it('uses the singular for one trial and one error', () => {
    expect(describePassed({ passed: 1, failed: 0, errors: 1 }, 'trial')).toBe(
      '1 of 1 trial passed, 1 error',
    );
  });

  it('leaves the noun out when it is empty', () => {
    expect(describePassed({ passed: 7, failed: 1, errors: 2 }, '')).toBe('7 of 8 passed, 2 errors');
  });

  it('counts a task where every trial is an error as zero of zero', () => {
    expect(describePassed({ passed: 0, failed: 0, errors: 3 }, '')).toBe('0 of 0 passed, 3 errors');
  });
});
