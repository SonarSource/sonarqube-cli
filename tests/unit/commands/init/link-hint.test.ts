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

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

import { createCommandTree } from '@/commands/command-tree.ts';
import { linkCommand, linkCommandFor } from '@/commands/init/steps/mapping.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';

function posixWords(command: string): string[] {
  return [...command.matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map(([, quoted, bare]) =>
    quoted === undefined ? bare : quoted.replaceAll(String.raw`'\''`, "'"),
  );
}

/** What `sonar link` reads from the hint: its operands, with no option left unrecognized. */
function parseWithLinkCommand(hint: string): { operands: string[]; unknown: string[] } {
  const words = posixWords(hint);
  expect(words.slice(0, 2)).toEqual(['sonar', 'link']);
  const link = createCommandTree({ console: new FakeConsole() }).commands.find(
    (command) => command.name() === 'link',
  );
  if (!link) {
    throw new Error('the link command is not registered');
  }
  const { operands, unknown } = link.parseOptions(words.slice(2));
  return { operands, unknown };
}

describe.skipIf(process.platform === 'win32')('linkCommand', () => {
  it('names only the key for a project at the root, which replaces the links', () => {
    expect(parseWithLinkCommand(linkCommand('my_key', '.', undefined))).toEqual({
      operands: ['my_key'],
      unknown: [],
    });
  });

  it('names the folder for a nested project, which keeps the other links', () => {
    expect(parseWithLinkCommand(linkCommand('my_key', 'services/api', undefined))).toEqual({
      operands: ['services/api=my_key'],
      unknown: [],
    });
  });

  it('keeps a path with spaces and quotes as one argument', () => {
    const path = "my app/it's";
    expect(parseWithLinkCommand(linkCommand('my_key', path, undefined))).toEqual({
      operands: [`${path}=my_key`],
      unknown: [],
    });
  });

  it('names the root as a folder for a root of a monorepo, so the other links stay', () => {
    const hint = linkCommand('my_key', '.', undefined, true);

    expect(hint).toBe('sonar link .=my_key');
    expect(parseWithLinkCommand(hint)).toEqual({ operands: ['.=my_key'], unknown: [] });
  });

  it('prefixes the directory to run from', () => {
    expect(linkCommand('my_key', '.', '/work/repo')).toBe('cd /work/repo && sonar link my_key');
  });
});

describe.skipIf(process.platform === 'win32')('linkCommandFor', () => {
  it('runs a folder hint from the repository root, whichever folder it is shown in', async () => {
    const repo = canonicalizePath(mkdtempSync(join(tmpdir(), 'link-hint-')));
    mkdirSync(join(repo, 'services', 'api'), { recursive: true });
    Bun.spawnSync(['git', 'init', '-q', repo]);
    const original = process.cwd();
    try {
      process.chdir(join(repo, 'services'));
      expect(await linkCommandFor('my_key', join(repo, 'services', 'api'))).toBe(
        `cd ${repo} && sonar link services/api=my_key`,
      );
      // A bare key does not depend on the current folder.
      expect(await linkCommandFor('my_key', repo)).toBe('sonar link my_key');

      process.chdir(repo);
      expect(await linkCommandFor('my_key', join(repo, 'services', 'api'))).toBe(
        'sonar link services/api=my_key',
      );
    } finally {
      process.chdir(original);
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
