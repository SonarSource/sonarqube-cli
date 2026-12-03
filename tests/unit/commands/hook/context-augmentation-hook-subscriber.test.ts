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

import { afterEach, describe, expect, it, mock } from 'bun:test';

import { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { setMockLogger } from '@/core/observability/logger.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';

afterEach(() => {
  setMockLogger(null);
  delete process.env.KNOWLEDGE_PILOT_ENABLED;
});

describe('matchesContextAugmentationTool', () => {
  it('matches every tool in the CAG matcher', async () => {
    const { matchesContextAugmentationTool } =
      await import('@/commands/hook/context-augmentation-hook-subscriber.ts');
    for (const tool of ['Bash', 'PowerShell', 'Monitor', 'Read']) {
      expect(matchesContextAugmentationTool(tool)).toBe(true);
    }
  });

  it('does not match SQAA-owned tools without the learned-context pilot', async () => {
    const { matchesContextAugmentationTool } =
      await import('@/commands/hook/context-augmentation-hook-subscriber.ts');
    expect(matchesContextAugmentationTool('Edit')).toBe(false);
    expect(matchesContextAugmentationTool('Write')).toBe(false);
  });

  it('matches Edit and Write under the learned-context pilot', async () => {
    process.env.KNOWLEDGE_PILOT_ENABLED = 'true';
    const { matchesContextAugmentationTool } =
      await import('@/commands/hook/context-augmentation-hook-subscriber.ts');
    expect(matchesContextAugmentationTool('Edit')).toBe(true);
    expect(matchesContextAugmentationTool('Write')).toBe(true);
    expect(matchesContextAugmentationTool('Glob')).toBe(false);
  });
});

describe('learnedContextPilotEnabled', () => {
  it('reads the same truthy values as the engine', async () => {
    const { learnedContextPilotEnabled } =
      await import('@/commands/hook/context-augmentation-hook-subscriber.ts');
    for (const value of ['true', '1', 'YES', ' on ']) {
      expect(learnedContextPilotEnabled({ KNOWLEDGE_PILOT_ENABLED: value })).toBe(true);
    }
    for (const value of [undefined, '', 'false', '0', 'off']) {
      expect(learnedContextPilotEnabled({ KNOWLEDGE_PILOT_ENABLED: value })).toBe(false);
    }
  });
});

describe('additionalContextFrom', () => {
  it('returns the engine context, or none for empty or unparsable output', async () => {
    const { additionalContextFrom } =
      await import('@/commands/hook/context-augmentation-hook-subscriber.ts');
    expect(
      additionalContextFrom(
        '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"# Learned context"}}',
      ),
    ).toEqual({ decision: 'context', additionalContext: '# Learned context' });
    expect(additionalContextFrom('')).toEqual({ decision: 'none' });
    expect(additionalContextFrom('{}')).toEqual({ decision: 'none' });
    expect(additionalContextFrom('{"hookSpecificOutput":{"additionalContext":"  "}}')).toEqual({
      decision: 'none',
    });
    expect(additionalContextFrom('not json')).toEqual({ decision: 'none' });
  });
});

describe('contextAugmentationPostToolUseSubscriber', () => {
  it('captures the engine output for Edit so it merges with SQAA context', async () => {
    const runContextPassthroughMock = mock(() => Promise.resolve());
    const runContextCaptureMock = mock(() =>
      Promise.resolve('{"hookSpecificOutput":{"additionalContext":"# Learned context"}}'),
    );
    void mock.module('@/commands/context/index.ts', () => ({
      runContextPassthrough: runContextPassthroughMock,
      runContextCapture: runContextCaptureMock,
    }));

    const { createContextAugmentationPostToolUseSubscriber } =
      await import('@/commands/hook/context-augmentation-hook-subscriber.ts');

    const ctx = new CommandInvocationContext(new FakeConsole());
    const result = await createContextAugmentationPostToolUseSubscriber(ctx).handle(
      { tool_name: 'Edit', tool_input: { file_path: '/repo/a.py' } },
      '{"tool_name":"Edit"}',
    );

    expect(result).toEqual({ decision: 'context', additionalContext: '# Learned context' });
    expect(runContextCaptureMock).toHaveBeenCalledWith('__hook', ['Claude'], {
      stdinPayload: '{"tool_name":"Edit"}',
      ctx,
    });
    expect(runContextPassthroughMock).not.toHaveBeenCalled();
  });

  it('forwards raw stdin to CAG and reports handled', async () => {
    const runContextPassthroughMock = mock(() => Promise.resolve());
    void mock.module('@/commands/context/index.ts', () => ({
      runContextPassthrough: runContextPassthroughMock,
      runContextCapture: mock(() => Promise.resolve('')),
    }));

    const { createContextAugmentationPostToolUseSubscriber } =
      await import('@/commands/hook/context-augmentation-hook-subscriber.ts');

    const fake = new FakeConsole();
    const ctx = new CommandInvocationContext(fake);
    const result = await createContextAugmentationPostToolUseSubscriber(ctx).handle(
      { tool_name: 'Bash' },
      '{"tool_name":"Bash"}',
    );

    expect(result).toEqual({ decision: 'handled' });
    expect(runContextPassthroughMock).toHaveBeenCalledWith('__hook', ['Claude'], {
      stdinPayload: '{"tool_name":"Bash"}',
      ctx,
    });
  });

  it('swallows a forwarding failure and reports none instead of throwing', async () => {
    const warnings: string[] = [];
    setMockLogger({
      debug: () => {},
      error: () => {},
      info: () => {},
      log: () => {},
      success: () => {},
      warn: (message) => warnings.push(message),
    });
    const runContextPassthroughMock = mock(() => Promise.reject(new Error('Not authenticated.')));
    void mock.module('@/commands/context/index.ts', () => ({
      runContextPassthrough: runContextPassthroughMock,
      runContextCapture: mock(() => Promise.resolve('')),
    }));

    const { createContextAugmentationPostToolUseSubscriber } =
      await import('@/commands/hook/context-augmentation-hook-subscriber.ts');

    const result = await createContextAugmentationPostToolUseSubscriber(
      new CommandInvocationContext(new FakeConsole()),
    ).handle({ tool_name: 'Bash' }, '{"tool_name":"Bash"}');

    expect(result).toEqual({ decision: 'none' });
    expect(warnings).toEqual(['Vortex Context augmentation skipped: Not authenticated.']);
  });
});
