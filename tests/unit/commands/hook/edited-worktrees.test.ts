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
import { canonicalizePath } from '@/core/io/fs-utils.ts';

import { commitFile, git, initGitRepo } from '../../../integration/specs/hook/git-test-helpers.ts';

describe('resolveEditedWorktrees and fingerprintEditedWorktrees', () => {
  let root: string;

  beforeEach(() => {
    clearGitStdoutCache();
    root = canonicalizePath(mkdtempSync(join(tmpdir(), 'edited-worktrees-')));
  });

  afterEach(() => {
    clearGitStdoutCache();
    rmSync(root, { recursive: true, force: true });
  });

  it('returns empty for missing inputs or non-git workspace roots', async () => {
    expect(await resolveEditedWorktrees([], ['/a.ts'])).toEqual([]);
    expect(await resolveEditedWorktrees([root], [])).toEqual([]);
    const file = join(root, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    expect(await resolveEditedWorktrees([root], [file])).toEqual([]);
  });

  it('groups valid edits across main and linked worktrees while skipping unborn, outside, and ENOTDIR paths', async () => {
    const main = join(root, 'main');
    const linked = join(root, 'linked');
    const unborn = join(root, 'unborn');
    const outside = join(root, 'outside');
    initGitRepo(main);
    const mainBranch = git(['branch', '--show-current'], main) || undefined;
    commitFile(main, 'base.ts', 'export const base = 1;\n');
    git(['worktree', 'add', '-b', 'branch-b', linked], main);
    initGitRepo(unborn);
    mkdirSync(outside, { recursive: true });

    const mainFile = join(main, 'base.ts');
    const linkedFile = join(linked, 'new.ts');
    const unbornFile = join(unborn, 'u.ts');
    const outsideFile = join(outside, 'o.ts');
    writeFileSync(linkedFile, 'export const linked = 2;\n');
    writeFileSync(unbornFile, 'export const unborn = 3;\n');
    writeFileSync(outsideFile, 'export const outside = 4;\n');

    const targets = await resolveEditedWorktrees(
      [main, main, unborn],
      [mainFile, mainFile, linkedFile, unbornFile, outsideFile, join(mainFile, 'stale.ts')],
    );

    expect(targets).toEqual([
      { cwd: linked, editedFiles: [linkedFile], branch: 'branch-b' },
      { cwd: main, editedFiles: [mainFile], branch: mainBranch },
    ]);

    const hashA = fingerprintEditedWorktrees(targets);
    const hashReversed = fingerprintEditedWorktrees([...targets].reverse());
    expect(hashA).toBe(hashReversed);
    expect(fingerprintEditedWorktrees([{ ...targets[0], branch: 'other' }, targets[1]])).not.toBe(
      hashA,
    );
  });

  it('matches files in subdirectories of a main checkout and a worktree linked to a bare root', async () => {
    const main = join(root, 'main');
    const bare = join(root, 'bare.git');
    const linked = join(root, 'linked');
    initGitRepo(main);
    mkdirSync(join(main, 'src'));
    commitFile(main, 'src/base.ts', 'export const base = 1;\n');
    git(['clone', '--bare', main, bare], root);
    git(['worktree', 'add', '-b', 'branch-b', linked], bare);

    const file = join(main, 'src', 'base.ts');
    expect(await resolveGitWorktreeIdentity(file)).toEqual({
      repoRoot: main,
      commonDir: join(main, '.git'),
    });
    const linkedFile = join(linked, 'src', 'base.ts');
    const [target] = await resolveEditedWorktrees([bare, bare], [linkedFile, linkedFile]);
    expect(target).toEqual({ cwd: linked, editedFiles: [linkedFile], branch: 'branch-b' });
    expect(
      await isEditedWorktreeStillValid([bare], {
        ...target,
        editedFiles: [linkedFile, linkedFile],
      }),
    ).toBe(true);
  });

  it('rejects a stale worktree path replaced by an unrelated repository unless explicitly listed as a workspace root', async () => {
    const main = join(root, 'main');
    const replaced = join(root, 'replaced');
    initGitRepo(main);
    commitFile(main, 'base.ts', 'export const base = 1;\n');
    git(['worktree', 'add', '-b', 'branch-b', replaced], main);

    // Leave the linked worktree metadata unpruned in `main` and replace the directory with an unrelated repo.
    rmSync(replaced, { recursive: true, force: true });
    initGitRepo(replaced);
    const replacedBranch = git(['branch', '--show-current'], replaced) || undefined;
    commitFile(replaced, 'unrelated.ts', 'export const unrelated = 1;\n');
    const unrelatedFile = join(replaced, 'unrelated.ts');

    expect(await resolveEditedWorktrees([main], [unrelatedFile])).toEqual([]);
    expect(await resolveEditedWorktrees([main, replaced], [unrelatedFile])).toEqual([
      { cwd: replaced, editedFiles: [unrelatedFile], branch: replacedBranch },
    ]);
  });

  it('revalidates worktree ownership and branch without stale cached Git metadata', async () => {
    const main = join(root, 'main');
    const linked = join(root, 'linked');
    initGitRepo(main);
    commitFile(main, 'base.ts', 'export const base = 1;\n');
    git(['worktree', 'add', '-b', 'branch-b', linked], main);
    const linkedFile = join(linked, 'new.ts');
    writeFileSync(linkedFile, 'export const linked = 2;\n');

    expect(await resolveMainWorktreeRoot(linked)).toBe(main);
    const [initial] = await resolveEditedWorktrees([main], [linkedFile]);
    expect(initial).toEqual({ cwd: linked, editedFiles: [linkedFile], branch: 'branch-b' });
    expect(await isEditedWorktreeStillValid([main], initial)).toBe(true);

    // Branch change invalidates pre-captured target metadata.
    git(['checkout', '-b', 'branch-c'], linked);
    expect(await isEditedWorktreeStillValid([main], initial)).toBe(false);
    git(['checkout', 'branch-b'], linked);
    expect(await isEditedWorktreeStillValid([main], initial)).toBe(true);

    // Replacing the linked worktree with an unrelated repo on the same branch must fail uncached checks.
    rmSync(linked, { recursive: true, force: true });
    initGitRepo(linked);
    git(['checkout', '-b', 'branch-b'], linked);
    commitFile(linked, 'new.ts', 'export const linked = 2;\n');

    expect(await isEditedWorktreeStillValid([main], initial)).toBe(false);
    expect(await resolveMainWorktreeRoot(linked)).toBe(linked);
    expect(await resolveEditedWorktrees([main], [linkedFile])).toEqual([]);
  });

  it('rejects revalidation when an edited file becomes a symlink, gitignored, or binary', async () => {
    const main = join(root, 'main');
    initGitRepo(main);
    commitFile(main, 'base.ts', 'export const base = 1;\n');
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

    // Newly ignored regular file must fail validation.
    writeFileSync(join(main, '.gitignore'), 'secret.ts\nnew.ts\n');
    expect(await isEditedWorktreeStillValid([main], initial)).toBe(false);

    // Overwriting with binary content must fail validation.
    writeFileSync(join(main, '.gitignore'), 'secret.ts\n');
    writeFileSync(editedFile, 'abc\0xyz');
    expect(await isEditedWorktreeStillValid([main], initial)).toBe(false);
  });
});
