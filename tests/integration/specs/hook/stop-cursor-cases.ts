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

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';

import { canonicalizePath } from '@/core/io/fs-utils.ts';

import type { CliResult, TestHarness } from '../../harness';
import type { SqaaResponseConfig } from '../../harness/fake-sonarqube-server.ts';
import { parseSqaaRequestBody } from '../analyze/sqaa-request-helpers.ts';
import { commitFile, git, initGitRepo } from './git-test-helpers.ts';

interface CursorStopTestContext {
  harness: TestHarness;
  serverUrl: string;
  response: SqaaResponseConfig;
  BAD: string;
  GOOD: string;
  cursorEdit: (file: string, extra?: Record<string, unknown>) => Promise<void>;
  invokeCursor: (extra?: Record<string, unknown>) => Promise<CliResult>;
  expectCursorContinuation: (result: CliResult) => void;
  expectSilentStop: (result: CliResult) => void;
  analyses: () => Array<{ body?: string }>;
  readCursorState: (sessionId?: string) => {
    count: number | undefined;
    locks: number | undefined;
    successful: number | undefined;
  };
  withDb: <T>(operation: (db: Database) => T) => T;
}

export function registerCursorTurnEditTests(context: CursorStopTestContext): void {
  const {
    BAD,
    GOOD,
    cursorEdit,
    invokeCursor,
    expectCursorContinuation,
    expectSilentStop,
    analyses,
    readCursorState,
    withDb,
  } = context;

  async function editBothWorktrees() {
    const linked = join(dirname(context.harness.cwd.path), 'second tree');
    git(['worktree', 'add', '-b', 'branch-b', linked], context.harness.cwd.path);
    for (const root of [context.harness.cwd.path, linked]) {
      const path = join(root, 'src/new.ts');
      writeFileSync(path, BAD);
      await cursorEdit(path);
    }
    return linked;
  }

  describe('Cursor', () => {
    it.each(['aborted', 'error', undefined])(
      'skips analysis for Cursor status %j',
      async (status) => {
        context.harness.cwd.writeFile('src/new.ts', BAD);
        await cursorEdit(context.harness.cwd.file('src/new.ts').path);
        expectSilentStop(await invokeCursor({ status }));
        expectSilentStop(await invokeCursor());
        expect(analyses()).toHaveLength(0);
      },
      15000,
    );

    it.each([
      { name: 'missing roots', workspaceRoots: undefined },
      { name: 'an empty array', workspaceRoots: [] },
      { name: 'a non-string root', workspaceRoots: [42] },
      { name: 'a blank root', workspaceRoots: ['   '] },
    ])(
      'allows stopping with $name',
      async ({ workspaceRoots }) => {
        context.harness.cwd.writeFile('src/new.ts', BAD);
        await cursorEdit(context.harness.cwd.file('src/new.ts').path);
        expectSilentStop(await invokeCursor({ workspace_roots: workspaceRoots }));
        expect(analyses()).toHaveLength(0);
      },
      15000,
    );

    it('normalizes Cursor drive paths and accepts edits under the second root', async () => {
      context.harness.cwd.writeFile('src/new.ts', BAD);
      const root =
        process.platform === 'win32' ? '/' + context.harness.cwd.path : context.harness.cwd.path;
      await cursorEdit(root + '/src/new.ts');
      const result = await invokeCursor({
        workspace_roots: [context.harness.userHome.path, root],
      });
      expectCursorContinuation(result);
      expect(analyses()).toHaveLength(1);
    }, 30_000);

    it('makes no analysis request on a read-only turn in a dirty checkout', async () => {
      context.harness.cwd.writeFile('src/tracked.ts', GOOD);
      context.harness.cwd.writeFile('src/unrelated.ts', BAD);
      const result = await invokeCursor();
      expect(analyses()).toHaveLength(0);
      expect(result.stdout).toBe('');
    }, 30_000);

    it('analyzes only the edited file in the linked worktree, even after a commit', async () => {
      const linked = join(dirname(context.harness.cwd.path), 'linked');
      git(['worktree', 'add', '-b', 'branch-b', linked], context.harness.cwd.path);
      context.harness.cwd.writeFile('src/unrelated.ts', BAD);
      writeFileSync(join(linked, 'sonar-project.properties'), 'sonar.projectKey=linked\n');
      const file = join(linked, 'src/new.ts');
      writeFileSync(file, GOOD);
      await cursorEdit(file);
      git(['add', 'src/new.ts'], linked);
      git(['commit', '-m', 'turn'], linked);
      context.response.issues = [];
      const result = await invokeCursor();
      expect(result.stdout).toBe('');
      expect(analyses()).toHaveLength(1);
      expect(parseSqaaRequestBody(analyses()[0].body).files).toHaveLength(1);
      expect(analyses().map(({ body }) => parseSqaaRequestBody(body))).toMatchObject([
        {
          branchName: 'branch-b',
          projectKey: 'linked',
          analysisDepth: 'DEEP',
          files: [{ path: 'src/new.ts', content: GOOD }],
        },
      ]);
    }, 30_000);

    it('separates identical paths in two worktrees and counts one follow-up', async () => {
      const linked = await editBothWorktrees();
      const result = await invokeCursor();
      const message = JSON.parse(result.stdout).followup_message;
      expect(message).toContain('Fix only the listed files');
      expect(message).toContain(canonicalizePath(context.harness.cwd.path));
      expect(message).toContain(canonicalizePath(linked));
      expect(message).toContain('branch-b');
      expect(message.match(/Use Number.isNaN/g)).toHaveLength(2);
      expect(analyses()).toHaveLength(2);
      expect(readCursorState()).toEqual({ count: 1, locks: 0, successful: 1 });
    }, 30_000);

    it('suppresses the entire follow-up when the second worktree analysis fails', async () => {
      await editBothWorktrees();
      let requests = 0;
      context.response.beforeSqaaResponse = () => {
        if (++requests === 2) {
          context.response.errors = [{ code: 'INTERNAL_ERROR', message: 'Failed' }];
        }
        return Promise.resolve();
      };
      expectSilentStop(await invokeCursor());
      expect(analyses()).toHaveLength(2);
      expect(readCursorState()).toEqual({ count: 0, locks: 0, successful: 0 });
    }, 30_000);

    it('does not report or cache partial findings when a second repo has no project', async () => {
      const { cwd } = context.harness;
      const other = join(dirname(cwd.path), 'unconfigured');
      initGitRepo(other);
      commitFile(other, 'new.ts', BAD);
      await cursorEdit(cwd.file('src/tracked.ts').path);
      await cursorEdit(join(other, 'new.ts'));
      expectSilentStop(await invokeCursor({ workspace_roots: [cwd.path, other] }));
      expect(analyses()).toHaveLength(1);
      expect(readCursorState()).toEqual({ count: 0, locks: 0, successful: 0 });
    }, 30_000);

    it('skips an incompletely mapped worktree before submitting any files', async () => {
      const { cwd } = context.harness;
      const project = {
        serverUrl: context.serverUrl,
        organization: 'org',
        projectKey: 'p',
        path: 'src',
      };
      git(['rm', 'sonar-project.properties'], cwd.path);
      cwd.writeFile('.sonar-config.json', JSON.stringify({ project }));
      cwd.writeFile('unmapped.ts', BAD);
      await cursorEdit(cwd.file('unmapped.ts').path);
      await cursorEdit(cwd.file('src/tracked.ts').path);
      expectSilentStop(await invokeCursor());
      expect(analyses()).toHaveLength(0);
      expect(readCursorState()).toEqual({ count: 0, locks: 0, successful: 0 });
    }, 30_000);

    it('isolates concurrent conversations and generations and never replays an edit', async () => {
      const { cwd } = context.harness;
      cwd.writeFile('src/new.ts', BAD);
      cwd.writeFile('src/tracked.ts', GOOD);
      cwd.writeFile('src/unrelated.ts', BAD);
      const file = cwd.file('src/new.ts').path;
      await cursorEdit(file);
      await cursorEdit(file);
      await cursorEdit(cwd.file('src/tracked.ts').path, { generation_id: 'next' });
      await cursorEdit(cwd.file('src/unrelated.ts').path, { sessionId: 'other' });
      const [first, other] = await Promise.all([
        invokeCursor(),
        invokeCursor({ sessionId: 'other' }),
      ]);
      expectCursorContinuation(first);
      expectCursorContinuation(other);
      expect(JSON.parse(first.stdout).followup_message).toContain('src/new.ts');
      expect(JSON.parse(other.stdout).followup_message).toContain('src/unrelated.ts');
      expectSilentStop(await invokeCursor());
      expectCursorContinuation(await invokeCursor({ generation_id: 'next' }));
      const requests = analyses().map(({ body }) => parseSqaaRequestBody(body).files);
      expect(requests.map((files) => files?.length)).toEqual([1, 1, 1]);
      const paths = requests.slice(0, 2).map((files) => files?.[0].path);
      expect(paths).toContain('src/new.ts');
      expect(paths).toContain('src/unrelated.ts');
      expect(requests[2]).toMatchObject([{ path: 'src/tracked.ts', content: GOOD }]);
    }, 30_000);

    it('keeps a re-edit during analysis for the next stop and suppresses stale feedback', async () => {
      const { cwd } = context.harness;
      const file = cwd.file('src/tracked.ts').path;
      await cursorEdit(file);
      context.response.beforeSqaaResponse = async () => {
        cwd.writeFile('src/tracked.ts', BAD + '// new edit');
        await cursorEdit(file);
      };
      expectSilentStop(await invokeCursor());
      context.response.beforeSqaaResponse = undefined;
      expectCursorContinuation(await invokeCursor());
      expect(analyses()).toHaveLength(2);
    }, 30_000);

    it('expires abandoned edits and skips malformed or unavailable state', async () => {
      context.harness.cwd.writeFile('src/new.ts', BAD);
      const file = context.harness.cwd.file('src/new.ts').path;
      await cursorEdit(file);
      expectSilentStop(await invokeCursor({ generation_id: undefined }));
      withDb((db) => db.run('UPDATE vortex_turn_edits SET updated_at = 0'));
      expectSilentStop(await invokeCursor());
      withDb((db) => db.run('DROP TABLE vortex_turn_edits'));
      await cursorEdit(file);
      expectSilentStop(await invokeCursor());
      expect(analyses()).toHaveLength(0);
    }, 30_000);
  });
}
