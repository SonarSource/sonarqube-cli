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

import { buildA3sAnalyzeArgs, runA3sAnalyze } from '@/commands/analyze/a3s-analyze.ts';
import { CommandFailedError, InvalidOptionError } from '@/core/commands/command-error.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';

describe('buildA3sAnalyzeArgs', () => {
  it.each([
    [{}, []],
    [{ format: 'text' as const }, []],
    [{ format: 'json' as const }, ['--format', 'json']],
    [{ file: ['a.ts', 'b.ts'] }, ['--file', 'a.ts', '--file', 'b.ts']],
    [{ staged: true, base: 'main', force: true }, []],
    [
      { branch: 'feat', project: 'proj', depth: 'DEEP', format: 'json' as const },
      ['--branch', 'feat', '--depth', 'DEEP', '--format', 'json'],
    ],
  ])('forwards %j as %j', (options, expected) => {
    expect(buildA3sAnalyzeArgs(options)).toEqual(expected);
  });
});

describe('runA3sAnalyze', () => {
  const changeSet = (files: string[]) => () =>
    Promise.resolve({ files, ignored: [], repoRoot: process.cwd() });
  const unreachable = () => Promise.reject(new Error('should not be called'));

  function contextWith(console: FakeConsole): CommandInvocationContext {
    return {
      console,
      resolveAuthOrNull: () => Promise.resolve({}),
    } as unknown as CommandInvocationContext;
  }

  it('fails when the organization UUID cannot be resolved', async () => {
    const error = await runA3sAnalyze({ file: ['a.ts'] }, contextWith(new FakeConsole()), {
      resolveOrganizationUuid: () => Promise.resolve(null),
      resolveChangeSet: unreachable,
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CommandFailedError);
  });

  it('reports an empty change set without calling the binary', async () => {
    const console = new FakeConsole();

    await runA3sAnalyze({}, contextWith(console), {
      resolveOrganizationUuid: unreachable,
      resolveChangeSet: changeSet([]),
    });

    expect(console.calls.map((call) => call.args[0])).toEqual([
      'Vortex analysis: no files in the change set to analyze.',
    ]);
  });

  it('rejects --staged combined with --base', async () => {
    const error = await runA3sAnalyze(
      { staged: true, base: 'main' },
      contextWith(new FakeConsole()),
      { resolveOrganizationUuid: unreachable, resolveChangeSet: unreachable },
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidOptionError);
  });
});
