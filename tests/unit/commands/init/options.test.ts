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

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  parseFolders,
  rejectRemovedFolderOptions,
  validateIntentOptions,
  validateProjectKey,
  validateProjectName,
  warnIgnoredIntent,
  warnLinkKeyNamesFolder,
} from '@/commands/init/options.ts';
import { InvalidOptionError } from '@/core/commands/command-error.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';

describe('validation', () => {
  it('accepts a SonarQube key and trims it', () => {
    expect(validateProjectKey(' my_org:proj-1.x ')).toBe('my_org:proj-1.x');
  });

  it.each(['', '   ', '123', 'has space', 'slash/key', 'a'.repeat(401)])(
    'rejects the key %p',
    (key) => {
      expect(() => validateProjectKey(key)).toThrow(InvalidOptionError);
    },
  );

  it('rejects an empty name or one with control characters', () => {
    expect(validateProjectName('  My project ')).toBe('My project');
    expect(() => validateProjectName('  ')).toThrow(InvalidOptionError);
    expect(() => validateProjectName('bad\nname')).toThrow(InvalidOptionError);
    expect(() => validateProjectName('bad\nname')).toThrow(/^--name must be/);
    expect(() => validateProjectName('bad\nname', 'Project name')).toThrow(/^Project name must be/);
  });
});

describe('parseFolders', () => {
  let directory: string;
  let repo: string;
  beforeEach(() => {
    directory = canonicalizePath(mkdtempSync(join(tmpdir(), 'init-folders-')));
    repo = join(directory, 'repo');
    for (const path of ['.git', 'services/api', 'web', 'config=prod/app']) {
      mkdirSync(join(repo, path), { recursive: true });
    }
    mkdirSync(join(directory, 'other/.git'), { recursive: true });
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('resolves relative and absolute folders from cwd, with optional keys', () => {
    expect(parseFolders(['../services/api=api-key', join(repo, 'web')], join(repo, 'web'))).toEqual(
      {
        projectRoot: repo,
        folders: [
          { path: 'services/api', projectKey: 'api-key' },
          { path: 'web', projectKey: undefined },
        ],
      },
    );
  });
  it.skipIf(process.platform === 'win32')(
    'preserves leading and trailing spaces in folder names',
    () => {
      for (const name of [' api', 'api ', 'api']) mkdirSync(join(repo, name));
      expect(parseFolders([' api', 'api =key'], repo).folders).toEqual([
        { path: ' api', projectKey: undefined },
        { path: 'api ', projectKey: 'key' },
      ]);
    },
  );
  it('keeps path equals signs and splits only the last key-like tail', () => {
    expect(parseFolders(['config=prod/app'], repo).folders).toEqual([
      { path: 'config=prod/app', projectKey: undefined },
    ]);
    expect(parseFolders(['config=prod/app=key'], repo).folders).toEqual([
      { path: 'config=prod/app', projectKey: 'key' },
    ]);
  });
  it('keeps the current folder when no arguments were supplied', () => {
    expect(parseFolders([], join(repo, 'web'))).toEqual({
      projectRoot: join(repo, 'web'),
      folders: [],
    });
  });
  it('accepts a single folder in another repository', () => {
    expect(parseFolders(['../other'], repo).projectRoot).toBe(join(directory, 'other'));
  });
  it('rejects duplicate folders and keys', () => {
    expect(() => parseFolders(['web', './web'], repo)).toThrow(
      "Folder './web' is named more than once.",
    );
    expect(() => parseFolders(['web=key', 'services/api=key'], repo)).toThrow(
      /project 'key' more than once/,
    );
  });
  it('rejects folders in two repositories and folders outside a repository', () => {
    expect(() => parseFolders(['web', '../other'], repo)).toThrow(
      'All folders must be in the same git repository.',
    );
    expect(() => parseFolders(['repo', 'other'], directory)).toThrow(
      'All folders must be in the same git repository.',
    );
  });
  it('rejects a symlink that escapes the selected repository', () => {
    symlinkSync(join(directory, 'other'), join(repo, 'outside'), 'junction');
    expect(() => parseFolders(['web', 'outside'], repo)).toThrow(
      'All folders must be in the same git repository.',
    );
  });
  it('rejects several folders outside Git', () => {
    mkdirSync(join(directory, 'plain/a'), { recursive: true });
    mkdirSync(join(directory, 'plain/b'), { recursive: true });
    expect(() => parseFolders(['plain/a', 'plain/b'], directory)).toThrow(
      'All folders must be in the same git repository.',
    );
    expect(parseFolders(['plain/a'], directory).folders).toEqual([
      { path: '.', projectKey: undefined },
    ]);
  });
  it('says a file is not a folder', () => {
    writeFileSync(join(repo, 'notes.txt'), '');
    expect(() => parseFolders(['notes.txt'], repo)).toThrow("'notes.txt' is a file, not a folder.");
  });
  it('rejects a missing folder and invalid keys', () => {
    expect(() => parseFolders(['absent'], repo)).toThrow("Folder 'absent' does not exist.");
    expect(() => parseFolders(['web=bad key'], repo)).toThrow(/^Folder key must contain/);
    expect(() => parseFolders(['web='], repo)).toThrow(/^Folder key must contain/);
  });
  it.each([{ path: 'web' }, { root: ['web'] }])(
    'gives removed options a CliError remediation hint',
    (options) => {
      try {
        rejectRemovedFolderOptions(options);
        throw new Error('Expected invalid option');
      } catch (error) {
        expect(error).toBeInstanceOf(InvalidOptionError);
        expect((error as InvalidOptionError).exitCode).toBe(2);
        expect((error as InvalidOptionError).remediationHint).toBe(
          'Name the folders instead: sonar init services/api services/web',
        );
      }
    },
  );
});

describe('validateIntentOptions', () => {
  it('reads each intent option, and a bare --link as linking the project found', () => {
    expect(validateIntentOptions({})).toBeUndefined();
    expect(validateIntentOptions({ bind: true })).toEqual({ kind: 'bind' });
    expect(validateIntentOptions({ link: true })).toEqual({ kind: 'link' });
    expect(validateIntentOptions({ link: ' my-key ' })).toEqual({
      kind: 'link',
      projectKey: 'my-key',
    });
  });

  it('rejects an invalid --link key, naming the option', () => {
    expect(() => validateIntentOptions({ link: 'has space' })).toThrow(/^--link must contain/);
  });

  it('rejects --link and --bind together, naming each', () => {
    expect(() => validateIntentOptions({ link: true, bind: true })).toThrow(
      '--link, --bind cannot be combined',
    );
  });

  it('rejects --link <key> when several folders are selected', () => {
    expect(() => validateIntentOptions({ link: 'api-key', monorepo: true })).toThrow(
      '--link <key> names one project, but several folders are given.',
    );
    expect(validateIntentOptions({ monorepo: true })).toBeUndefined();
  });

  it('accepts a bare --link or --bind for several folders', () => {
    expect(validateIntentOptions({ bind: true, monorepo: true })).toEqual({ kind: 'bind' });
    expect(validateIntentOptions({ link: true, monorepo: true })).toEqual({ kind: 'link' });
  });
});

describe('warnIgnoredIntent', () => {
  function warnings(console: FakeConsole): string[] {
    return console.calls
      .filter((call) => call.method === 'warn')
      .map((call) => String(call.args[0]));
  }

  it('says nothing without an intent', () => {
    const console = new FakeConsole();
    warnIgnoredIntent(undefined, console);
    expect(warnings(console)).toEqual([]);
  });

  it('names the ignored option, and how to relink to a named key', () => {
    const console = new FakeConsole();
    warnIgnoredIntent({ kind: 'bind' }, console);
    warnIgnoredIntent({ kind: 'link', projectKey: 'other' }, console);
    expect(warnings(console)).toEqual([
      '--bind ignored: this directory is already linked in .sonar-config.json.',
      "--link ignored: this directory is already linked in .sonar-config.json. To link it to 'other' instead, run 'sonar link other'.",
    ]);
  });
});

describe('warnLinkKeyNamesFolder', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'link-key-'));
    mkdirSync(join(cwd, 'api'));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  function warnings(options: { link?: string | boolean; folders?: readonly string[] }): string[] {
    const console = new FakeConsole();
    warnLinkKeyNamesFolder(options, console, cwd);
    return console.calls
      .filter((call) => call.method === 'warn')
      .map((call) => String(call.args[0]));
  }

  it('warns when the key names an existing folder', () => {
    expect(warnings({ link: 'api' })).toEqual([
      "--link 'api' is read as a project key, but a folder named 'api' exists. To link that folder, put --link after it: sonar init api --link.",
    ]);
  });
  it.each([
    { link: 'other' },
    { link: true },
    { link: undefined },
    { link: 'api', folders: ['web'] },
  ])('says nothing for %o', (options) => {
    expect(warnings(options)).toEqual([]);
  });
});
