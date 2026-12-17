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

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { parseLinkArguments, rejectRemovedLinkOptions } from '@/commands/link/arguments.ts';
import { InvalidOptionError } from '@/core/commands/command-error.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';

describe('parseLinkArguments', () => {
  let dir: string;

  beforeEach(() => {
    dir = canonicalizePath(mkdtempSync(join(tmpdir(), 'link-arguments-')));
    mkdirSync(join(dir, 'services', 'api'), { recursive: true });
    mkdirSync(join(dir, 'services', 'web'));
    // Several folders must share a git repository.
    Bun.spawnSync(['git', 'init', '-q', dir]);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function failure(args: string[]): InvalidOptionError {
    try {
      parseLinkArguments(args, dir);
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidOptionError);
      return error as InvalidOptionError;
    }
    throw new Error('expected the arguments to be rejected');
  }

  it('prompts when nothing is named', () => {
    expect(parseLinkArguments([], dir)).toEqual({ kind: 'prompt' });
  });

  it('reads a word without "=" as the project key of the repository root', () => {
    expect(parseLinkArguments(['acme_api'], dir)).toEqual({ kind: 'key', projectKey: 'acme_api' });
  });

  it('reads each <folder>=<key> as a folder link, relative to the given directory', () => {
    const request = parseLinkArguments(['services/api=acme_api', 'services/web=acme_web'], dir);

    expect(request).toEqual({
      kind: 'folders',
      projectRoot: dir,
      folders: [
        { path: 'services/api', projectKey: 'acme_api', argument: 'services/api=acme_api' },
        { path: 'services/web', projectKey: 'acme_web', argument: 'services/web=acme_web' },
      ],
    });
  });

  it('accepts the repository root as a folder', () => {
    expect(parseLinkArguments(['.=acme'], dir)).toMatchObject({
      kind: 'folders',
      folders: [{ path: '.', projectKey: 'acme' }],
    });
  });

  it('points a folder written without a key at the folder syntax', () => {
    const error = failure(['services/api']);

    expect(error.message).toBe("'services/api' is not a valid project key.");
    expect(error.remediationHint).toContain('sonar link services/api=<key>');
  });

  it('rejects several bare keys', () => {
    expect(failure(['a', 'b']).message).toBe('Only one project key can be given (got 2).');
  });

  it('rejects a bare key mixed with folder links', () => {
    expect(failure(['acme', 'services/api=acme_api']).message).toContain('cannot be combined');
  });

  it('rejects a folder that does not exist, a duplicate folder and a duplicate key', () => {
    expect(failure(['missing=a']).message).toBe("Folder 'missing' does not exist.");
    expect(failure(['services/api=a', 'services/api=b']).message).toBe(
      "Folder 'services/api' is named more than once.",
    );
    expect(failure(['services/api=a', 'services/web=a']).message).toBe(
      "Folder arguments name project 'a' more than once.",
    );
  });

  it('rejects an invalid key after "="', () => {
    expect(failure(['services/api=']).message).toContain('Folder key must contain only');
    expect(failure(['services/api=12345']).message).toContain('Folder key must contain only');
  });

  it('rejects a folder whose name contains "=" but gives no key', () => {
    mkdirSync(join(dir, 'a=b'));
    mkdirSync(join(dir, 'a=b', 'c'));

    expect(failure(['a=b/c']).message).toBe("'a=b/c' does not name a project key after '='.");
  });
});

describe('rejectRemovedLinkOptions', () => {
  it('accepts no removed option', () => {
    expect(() => rejectRemovedLinkOptions({})).not.toThrow();
  });

  it.each([{ path: 'services/api' }, { path: '' }, { monorepo: true }])(
    'rejects %j with the folder syntax as the hint',
    (options) => {
      try {
        rejectRemovedLinkOptions(options);
      } catch (error) {
        expect(error).toBeInstanceOf(InvalidOptionError);
        expect((error as InvalidOptionError).remediationHint).toBe(
          'Name the folders instead: sonar link services/api=<key> services/web=<key>',
        );
        return;
      }
      throw new Error('expected the option to be rejected');
    },
  );
});
