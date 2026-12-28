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
  mapWithConcurrencyLimit,
  runWithConcurrencyLimit,
} from '@/core/concurrency/concurrency-pool.ts';

describe('mapWithConcurrencyLimit', () => {
  it('bounds active tasks and keeps input order despite different completion times', async () => {
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const result = await mapWithConcurrencyLimit([1, 2, 3], 2, async (item) => {
      peak = Math.max(peak, ++active);
      if (item === 1) await gate;
      if (item === 3) release();
      active--;
      return item * 2;
    });
    expect(peak).toBe(2);
    expect(result).toEqual([2, 4, 6]);
  });

  it('stops scheduling and reports the first failure in input order', async () => {
    const started: string[] = [];
    const first = new Error('first');
    const result = mapWithConcurrencyLimit(['first', 'second', 'third'], 2, async (item) => {
      started.push(item);
      if (item === 'second') throw new Error('second');
      await Promise.resolve();
      throw first;
    });
    expect(await result.catch((error: unknown) => error)).toBe(first);
    expect(started).toEqual(['first', 'second']);
  });
});

it('runWithConcurrencyLimit still settles every task after a rejection', async () => {
  const error = new Error('first');
  const results = await runWithConcurrencyLimit([1, 2], 1, (item) =>
    item === 1 ? Promise.reject(error) : Promise.resolve(item),
  );
  expect(results).toEqual([
    { item: 1, status: 'rejected', reason: error },
    { item: 2, status: 'fulfilled', value: 2 },
  ]);
});
