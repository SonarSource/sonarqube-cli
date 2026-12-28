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

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import {
  filterEditedFiles,
  resolveChangeSet,
  resolveSqaaBranch,
  resolveSqaaBranchAtRepoRoot,
} from '@/commands/analyze/sqaa-changeset.ts';
import { clearGitStdoutCache } from '@/core/host/git/worktree.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';
import * as processLib from '@/core/process/process.ts';

let spawnProcessSpy: ReturnType<typeof spyOn>;
let tempDir: string | undefined;

function mockGitResponses(responses: Record<string, string | null>) {
  spawnProcessSpy.mockImplementation((_cmd: string, args: string[]) => {
    const key = args.join(' ');
    if (key in responses) {
      const stdout = responses[key];
      if (stdout === null) {
        return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'git failed' });
      }
      return Promise.resolve({ exitCode: 0, stdout, stderr: '' });
    }
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  });
}

beforeEach(() => {
  spawnProcessSpy = spyOn(processLib, 'spawnProcessWithTimeout');
});

afterEach(() => {
  spawnProcessSpy.mockRestore();
  clearGitStdoutCache();
  if (tempDir !== undefined) {
    rmSync(tempDir, { force: true, recursive: true });
    tempDir = undefined;
  }
});

describe('resolveSqaaBranch', () => {
  it('returns explicit branch without calling git branch detection', async () => {
    mockGitResponses({
      'rev-parse --show-toplevel': `${process.cwd()}\n`,
      'branch --show-current': 'main\n',
    });

    expect(await resolveSqaaBranch('override-branch')).toBe('override-branch');
    expect(
      spawnProcessSpy.mock.calls.some(([, args]: [string, string[]]) => args[0] === 'branch'),
    ).toBe(false);
  });

  it('auto-detects when explicit branch is omitted', async () => {
    mockGitResponses({
      'rev-parse --show-toplevel': `${process.cwd()}\n`,
      'branch --show-current': 'develop\n',
    });

    expect(await resolveSqaaBranch(undefined, '/path/to/repo/src/file.ts')).toBe('develop');
    expect(
      spawnProcessSpy.mock.calls.some(([, args]: [string, string[]]) => args[0] === 'rev-parse'),
    ).toBe(true);
  });

  it('skips repo-root resolution when knownRepoRoot is provided', async () => {
    mockGitResponses({
      'branch --show-current': 'feature/change-set\n',
    });

    expect(await resolveSqaaBranchAtRepoRoot(undefined, '/path/to/repo')).toBe(
      'feature/change-set',
    );
    expect(
      spawnProcessSpy.mock.calls.some(([, args]: [string, string[]]) => args[0] === 'rev-parse'),
    ).toBe(false);
  });

  it('resolveSqaaBranchAtRepoRoot: explicit branch wins without calling git', async () => {
    mockGitResponses({
      'branch --show-current': 'feature/change-set\n',
    });

    expect(await resolveSqaaBranchAtRepoRoot('override-branch', '/path/to/repo')).toBe(
      'override-branch',
    );
    expect(
      spawnProcessSpy.mock.calls.some(([, args]: [string, string[]]) => args[0] === 'branch'),
    ).toBe(false);
  });
});

describe('resolveChangeSet', () => {
  it.skipIf(process.platform === 'win32')(
    'excludes changed symlinks that resolve outside the repository',
    async () => {
      tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'sqaa-changeset-')));
      const repoRoot = join(tempDir, 'repo');
      const outsideFile = join(tempDir, 'outside.ts');
      const symlinkPath = join(repoRoot, 'external.ts');
      const insideFile = join(repoRoot, 'inside.ts');
      mkdirSync(repoRoot);
      writeFileSync(outsideFile, 'outside content');
      writeFileSync(insideFile, 'inside content');
      symlinkSync(outsideFile, symlinkPath);

      mockGitResponses({
        'rev-parse --show-toplevel': `${repoRoot}\n`,
        'rev-parse --verify --quiet HEAD': 'abc123\n',
        'diff --name-only --diff-filter=ACMR -z HEAD': 'external.ts\0inside.ts\0',
        'ls-files -z --others --exclude-standard': '',
      });

      const result = await resolveChangeSet(repoRoot);

      expect(result.files).toEqual([insideFile]);
      expect(result.ignored).toEqual([{ path: symlinkPath, reason: 'outside-repository' }]);
    },
  );
});

describe('filterEditedFiles', () => {
  it('names the Git command when a literal pathspec query fails', async () => {
    tempDir = canonicalizePath(mkdtempSync(join(tmpdir(), 'sqaa-filter-edited-')));
    const file = join(tempDir, 'file.ts');
    writeFileSync(file, 'export const value = 1;');
    spawnProcessSpy.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'failure' });
    const failure = await filterEditedFiles(tempDir, [file]).catch((error: unknown) => error);
    expect(failure).toMatchObject({ message: expect.stringContaining('git ls-files failed') });
  });

  it('excludes out-of-repo paths before invoking git ls-files and batches large lists', async () => {
    tempDir = canonicalizePath(mkdtempSync(join(tmpdir(), 'sqaa-filter-edited-')));
    const repoRoot = join(tempDir, 'repo');
    const outsideFile = join(tempDir, 'outside.ts');
    mkdirSync(repoRoot);
    writeFileSync(outsideFile, 'export const outside = 1;\n');
    const totalFiles = 205;
    const files: string[] = [];
    for (let i = 0; i < totalFiles; i++) {
      const path = join(repoRoot, `file-${i.toString().padStart(80, '0')}.ts`);
      writeFileSync(path, `export const v = ${i};\n`);
      files.push(path);
    }

    const batchSizes: number[] = [];
    const outsideRelative = relative(repoRoot, outsideFile);
    spawnProcessSpy.mockImplementation((_cmd: string, args: string[]) => {
      expect(args.slice(0, 2)).toEqual(['--literal-pathspecs', 'ls-files']);
      const pathspecs = args.slice(args.indexOf('--') + 1);
      expect(pathspecs).not.toContain(outsideRelative);
      expect(pathspecs.some((path) => path.includes('outside.ts'))).toBe(false);
      batchSizes.push(pathspecs.join(' ').length);
      return Promise.resolve({ exitCode: 0, stdout: `${pathspecs.join('\0')}\0`, stderr: '' });
    });

    const staleChildPath = join(files[0], 'child.ts');
    const filtered = await filterEditedFiles(repoRoot, [
      outsideFile,
      staleChildPath,
      files[0],
      ...files,
    ]);

    expect(filtered).toEqual(files);
    expect(batchSizes).toHaveLength(2);
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(16 * 1024);
  });
});
