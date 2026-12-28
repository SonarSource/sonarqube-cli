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

import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from 'bun:test';

import logger from '@/core/observability/logger.ts';
import { phaseItem } from '@/core/ui/console.ts';
import { QuietConsole } from '@/core/ui/quiet-console.ts';

describe('QuietConsole', () => {
  let quiet: QuietConsole;
  let debugSpy: Mock<typeof logger.debug>;
  let debugLines: string[];

  beforeEach(() => {
    quiet = new QuietConsole();
    debugLines = [];
    debugSpy = spyOn(logger, 'debug').mockImplementation((message: string, ...args: unknown[]) => {
      debugLines.push([message, ...args.map(String)].join(' '));
    });
  });

  afterEach(() => {
    debugSpy.mockRestore();
  });

  it('logs warnings and errors', () => {
    const warn = spyOn(logger, 'warn');
    const error = spyOn(logger, 'error');
    try {
      quiet.warn('something looks off');
      quiet.error('something failed');
      expect(warn).toHaveBeenCalledWith('[quiet] warn', 'something looks off');
      expect(error).toHaveBeenCalledWith('[quiet] error', 'something failed');
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('writes informational output to the debug log', () => {
    quiet.info('info message');
    quiet.success('success message');
    quiet.discreetSuccess('discreet message');
    quiet.text('text message');
    quiet.print('print message');
    quiet.blank();
    quiet.note('note content', 'Note title');
    quiet.phase('Installed', [phaseItem('Feature', 'done')]);
    quiet.intro('Intro title', 'subtitle');
    quiet.outro('Outro message', 'success');

    expect(debugLines).toEqual([
      '[quiet] info info message',
      '[quiet] success success message',
      '[quiet] discreetSuccess discreet message',
      '[quiet] text text message',
      '[quiet] print print message',
      '[quiet] blank',
      '[quiet] note Note title note content',
      '[quiet] phase Installed Feature [done]',
      '[quiet] intro Intro title subtitle',
      '[quiet] outro Outro message success',
    ]);
  });

  it('flattens multi-line note content into a single log line', () => {
    quiet.note(['first line', 'second line'], 'Title');

    expect(debugLines).toEqual(['[quiet] note Title first line | second line']);
  });

  it('logs optional message parts when present and omits them when absent', () => {
    quiet.note('content', 'Note title');
    quiet.note('content');
    quiet.intro('Intro title', 'subtitle');
    quiet.intro('Intro title');
    quiet.outro('Outro message', 'success', 'detail');
    quiet.outro('Outro message');
    quiet.text('text message');
    quiet.text('');

    expect(debugLines).toEqual([
      '[quiet] note Note title content',
      '[quiet] note content',
      '[quiet] intro Intro title subtitle',
      '[quiet] intro Intro title',
      '[quiet] outro Outro message success detail',
      '[quiet] outro Outro message',
      '[quiet] text text message',
      '[quiet] text',
    ]);
  });

  it('runs spinner tasks silently, propagating their outcome', async () => {
    const result = await quiet.withSpinner('Downloading', () => Promise.resolve('downloaded'));

    expect(result).toBe('downloaded');

    await expect(
      quiet.withSpinner('Verifying signature', () => Promise.reject(new Error('network down'))),
    ).rejects.toThrow('network down');
  });

  it('cancels prompts without waiting for input', async () => {
    expect(quiet.canPrompt()).toBe(false);
    expect(await quiet.textPrompt('Name')).toBeNull();
    expect(await quiet.confirmPrompt('Proceed?', true)).toBeNull();
    expect((await quiet.selectPromptResult('Pick', [{ value: 'a', label: 'A' }])).isErr()).toBe(
      true,
    );
    await quiet.pressEnterKeyPrompt('Press Enter');
    expect(quiet.unmeasured()).toBe(quiet);
    expect(await quiet.measureWait(() => Promise.resolve(42))).toBe(42);
    expect(quiet.userWaitMs()).toBe(0);
  });

  it('does not expose a formatted-output mode', () => {
    quiet.setFormattedOutputMode(true);
    quiet.setFormattedOutputMode(false);

    expect(quiet.isFormattedOutputMode()).toBe(false);
    expect(quiet.getMessagesForFormattedOutput()).toEqual([]);
    expect(debugLines).toEqual([
      '[quiet] setFormattedOutputMode true',
      '[quiet] setFormattedOutputMode false',
    ]);
  });
});
