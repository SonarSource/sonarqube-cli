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

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { QuietConsole } from '@/core/ui/quiet-console.ts';
import { TerminalConsole } from '@/core/ui/terminal-console.ts';

describe('TerminalConsole width', () => {
  const originalColumns = process.env.COLUMNS;
  const originalStdoutColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');

  function setStdoutColumns(value: number | undefined): void {
    Object.defineProperty(process.stdout, 'columns', { value, configurable: true });
  }

  beforeEach(() => {
    delete process.env.COLUMNS;
    setStdoutColumns(undefined);
  });

  afterEach(() => {
    if (originalColumns === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = originalColumns;
    if (originalStdoutColumns) {
      Object.defineProperty(process.stdout, 'columns', originalStdoutColumns);
    } else {
      delete (process.stdout as { columns?: number }).columns;
    }
  });

  it('falls back to 80 when COLUMNS is unset and stdout reports no width', () => {
    expect(new TerminalConsole().width()).toBe(80);
  });

  it('uses the stdout width when COLUMNS is exported but empty', () => {
    process.env.COLUMNS = '';
    setStdoutColumns(120);
    expect(new TerminalConsole().width()).toBe(120);
  });

  it.each(['abc', '0'])('ignores COLUMNS=%s and uses the stdout width', (value) => {
    process.env.COLUMNS = value;
    setStdoutColumns(100);
    expect(new TerminalConsole().width()).toBe(100);
  });

  it('falls back to 80 when COLUMNS is invalid and stdout reports no width', () => {
    process.env.COLUMNS = 'abc';
    expect(new TerminalConsole().width()).toBe(80);
  });

  it('prefers a valid COLUMNS over the stdout width', () => {
    process.env.COLUMNS = '72';
    setStdoutColumns(120);
    expect(new TerminalConsole().width()).toBe(72);
  });

  it('reports the same width through a QuietConsole', () => {
    process.env.COLUMNS = '64';
    expect(new QuietConsole(new TerminalConsole()).width()).toBe(64);
  });
});
