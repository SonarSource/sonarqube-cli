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

import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { fingerprintEditedWorktrees } from '@/commands/analyze/sqaa-fingerprint.ts';
import {
  isEditedWorktreeStillValid,
  resolveEditedWorktrees,
} from '@/commands/hook/agent-stop/edited-worktrees.ts';
import {
  clearGitStdoutCache,
  resolveGitWorktreeIdentity,
  resolveMainWorktreeRoot,
} from '@/core/host/git/worktree.ts';
import { canonicalizePath, isLocalAbsolutePath } from '@/core/io/fs-utils.ts';

import { commitFile, git, initGitRepo } from '../../../integration/specs/hook/git-test-helpers.ts';

it('only accepts drive-qualified local paths on Windows', () => {
  for (const path of [
    '//host/share/file',
    '\\\\host\\share\\file',
    '\\\\?\\C:\\file',
    '\\\\.\\device',
    'C:file',
    '/file',
  ]) {
    expect(isLocalAbsolutePath(path, 'win32')).toBe(false);
  }
  expect(isLocalAbsolutePath('C:\\file', 'win32')).toBe(true);
  expect(isLocalAbsolutePath('c:/file', 'win32')).toBe(true);
});

describe('resolveEditedWorktrees and fingerprintEditedWorktrees', () => {
  let root: string;
  let main: string;
  let linked: string;
  let mainFile: string;
  let linkedFile: string;

  beforeEach(() => {
    clearGitStdoutCache();
    root = canonicalizePath(mkdtempSync(join(tmpdir(), 'edited-worktrees-')));
    main = join(root, 'main');
    linked = join(root, 'linked');
    mainFile = join(main, 'src', 'base.ts');
    linkedFile = join(linked, 'src', 'base.ts');
    initGitRepo(main);
    mkdirSync(join(main, 'src'));
    commitFile(main, 'src/base.ts', 'export const base = 1;\n');
  });

  afterEach(() => {
    clearGitStdoutCache();
    rmSync(root, { recursive: true, force: true });
  });

  it('returns empty for missing inputs or non-git workspace roots', async () => {
    expect(await resolveEditedWorktrees([], ['/a.ts'])).toEqual([]);
    expect(await resolveEditedWorktrees([root], [])).toEqual([]);
    expect(await resolveEditedWorktrees([root], [mainFile])).toEqual([]);
  }, 20_000);

  it('groups only the recorded files across linked worktrees, excluding unrelated and unborn repos', async () => {
    const unborn = join(root, 'unborn');
    const nested = join(main, 'nested');
    git(['worktree', 'add', '-b', 'branch-b', linked], main);
    initGitRepo(unborn);
    initGitRepo(nested);
    commitFile(nested, 'other.ts', 'unrelated');
    writeFileSync(join(unborn, 'u.ts'), 'unborn');
    const targets = await resolveEditedWorktrees(
      [main, main, unborn],
      [
        mainFile,
        mainFile,
        linkedFile,
        join(unborn, 'u.ts'),
        join(nested, 'other.ts'),
        join(mainFile, 'stale.ts'),
      ],
    );
    expect(targets).toEqual([
      { cwd: linked, editedFiles: [linkedFile], branch: 'branch-b' },
      { cwd: main, editedFiles: [mainFile], branch: git(['branch', '--show-current'], main) },
    ]);
  }, 20_000);

  it('fingerprints selected content, paths and branches independently of input order', async () => {
    git(['worktree', 'add', '-b', 'branch-b', linked], main);
    const targets = await resolveEditedWorktrees([main], [mainFile, linkedFile]);
    const original = fingerprintEditedWorktrees(targets);
    expect(fingerprintEditedWorktrees([...targets].reverse())).toBe(original);
    expect(fingerprintEditedWorktrees(targets.slice(1))).not.toBe(original);
    expect(fingerprintEditedWorktrees([{ ...targets[0], branch: 'other' }, targets[1]])).not.toBe(
      original,
    );
    writeFileSync(join(main, 'untouched.ts'), 'not submitted');
    expect(fingerprintEditedWorktrees(targets)).toBe(original);
    writeFileSync(linkedFile, 'new content');
    expect(fingerprintEditedWorktrees(targets)).not.toBe(original);
  }, 20_000);

  it('matches nested files and a worktree linked to a bare root', async () => {
    const bare = join(root, 'bare.git');
    git(['clone', '--bare', main, bare], root);
    git(['worktree', 'add', '-b', 'branch-b', linked], bare);
    expect(await resolveGitWorktreeIdentity(mainFile)).toEqual({
      repoRoot: main,
      commonDir: join(main, '.git'),
    });
    const [target] = await resolveEditedWorktrees([bare], [linkedFile]);
    expect(target).toEqual({ cwd: linked, editedFiles: [linkedFile], branch: 'branch-b' });
    expect(await isEditedWorktreeStillValid([bare], target)).toBe(true);
  }, 20_000);

  it('rechecks branch and ownership even if an unrelated repository occupies a stale worktree path', async () => {
    git(['worktree', 'add', '-b', 'branch-b', linked], main);
    expect(await resolveMainWorktreeRoot(linked)).toBe(main);
    const [initial] = await resolveEditedWorktrees([main], [linkedFile]);
    git(['checkout', '-b', 'branch-c'], linked);
    expect(await isEditedWorktreeStillValid([main], initial)).toBe(false);

    // Leave the registration in main while replacing the checkout with an unrelated repo.
    rmSync(linked, { recursive: true, force: true });
    initGitRepo(linked);
    git(['checkout', '-b', 'branch-b'], linked);
    mkdirSync(join(linked, 'src'));
    commitFile(linked, 'src/base.ts', 'unrelated');
    expect(await isEditedWorktreeStillValid([main], initial)).toBe(false);
    expect(await resolveMainWorktreeRoot(linked)).toBe(linked);
    expect(await resolveEditedWorktrees([main, linked], [linkedFile])).toEqual([initial]);
  }, 20_000);

  it('rejects a recorded path redirected to a linked worktree before the first stop', async () => {
    git(['worktree', 'add', '-b', 'branch-b', linked], main);
    renameSync(join(main, 'src'), join(main, 'original'));
    symlinkSync(join(linked, 'src'), join(main, 'src'), 'junction');
    expect(await resolveEditedWorktrees([main], [mainFile])).toEqual([]);
  }, 20_000);

  it('rejects revalidation when an edited file becomes a symlink, gitignored, or binary', async () => {
    writeFileSync(join(main, '.gitignore'), 'secret.ts\n');
    const secretFile = join(main, 'secret.ts');
    writeFileSync(secretFile, 'export const secret = 1;\n');

    const editedFile = join(main, 'new.ts');
    writeFileSync(editedFile, 'export const ok = 1;\n');
    const [initial] = await resolveEditedWorktrees([main], [editedFile]);
    expect(await isEditedWorktreeStillValid([main], initial)).toBe(true);

    // Replacing the edited file with a symlink to an untouched ignored file must fail validation.
    if (process.platform !== 'win32') {
      rmSync(editedFile);
      symlinkSync(secretFile, editedFile);
      expect(await isEditedWorktreeStillValid([main], initial)).toBe(false);
      rmSync(editedFile);
      writeFileSync(editedFile, 'export const ok = 1;\n');
    }

    writeFileSync(join(main, '.gitignore'), 'secret.ts\nnew.ts\n');
    expect(await isEditedWorktreeStillValid([main], initial)).toBe(false);

    writeFileSync(join(main, '.gitignore'), 'secret.ts\n');
    writeFileSync(editedFile, 'abc\0xyz');
    expect(await isEditedWorktreeStillValid([main], initial)).toBe(false);
  }, 20_000);
});
