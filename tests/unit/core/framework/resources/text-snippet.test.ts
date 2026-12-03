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

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import { removeTextSnippet } from '@/core/framework/resources/text-snippet.ts';

const START = '<!-- sonar:begin:test -->';
const END = '<!-- sonar:end:test -->';

describe('removeTextSnippet', () => {
  let tempDir: string;
  let path: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sonar-snippet-removal-'));
    path = join(tempDir, 'AGENTS.md');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('leaves a missing file absent', async () => {
    await removeTextSnippet(path, START, END);
    expect(existsSync(path)).toBe(false);
  });

  for (const eol of ['\n', '\r\n']) {
    describe(eol === '\n' ? 'LF' : 'CRLF', () => {
      const block = [START, 'Managed instructions', END].join(eol);

      it('preserves unrelated instructions and removes every complete block', async () => {
        await writeFile(
          path,
          ['Before', '', block, '', 'Between', '', block, '', 'After', ''].join(eol),
        );

        await removeTextSnippet(path, START, END);

        expect(await readFile(path, 'utf8')).toBe(
          ['Before', '', 'Between', '', 'After', ''].join(eol),
        );
      });

      it('deletes a file containing only managed blocks and whitespace', async () => {
        await writeFile(path, [block, '', block, ''].join(eol));

        await removeTextSnippet(path, START, END);

        expect(existsSync(path)).toBe(false);
      });

      it('preserves an unmatched start before a complete block', async () => {
        const incomplete = ['Before', START, 'User instructions', ''].join(eol);
        await writeFile(path, incomplete + eol + block + eol);

        await removeTextSnippet(path, START, END);

        expect(await readFile(path, 'utf8')).toBe(incomplete);
      });

      it('preserves an incomplete trailing block', async () => {
        const incomplete = [START, 'User instructions', ''].join(eol);
        await writeFile(path, block + eol + incomplete);

        await removeTextSnippet(path, START, END);

        expect(await readFile(path, 'utf8')).toBe(incomplete);
      });

      it('removes an incomplete trailing block only when explicitly requested', async () => {
        await writeFile(path, ['Before', '', START, 'Legacy fragment', ''].join(eol));

        await removeTextSnippet(path, START, END, { requireEndMarker: false });

        expect(await readFile(path, 'utf8')).toBe('Before' + eol);
      });

      it('leaves a file without managed markers unchanged', async () => {
        const content = ['# User instructions', '', 'Keep this.', ''].join(eol);
        await writeFile(path, content);

        await removeTextSnippet(path, START, END);

        expect(await readFile(path, 'utf8')).toBe(content);
      });
    });
  }

  it.each([
    ['', END],
    [START, ''],
    ['', ''],
  ])('rejects empty markers without modifying the file: %j %j', async (startMarker, endMarker) => {
    const content = `${START}\nKeep these instructions.\n${END}\n`;
    await writeFile(path, content);

    const error = await removeTextSnippet(path, startMarker, endMarker).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(CommandFailedError);
    expect(error).toMatchObject({
      message: 'Text snippet start and end markers must not be empty.',
    });
    expect(await readFile(path, 'utf8')).toBe(content);
  });
});
