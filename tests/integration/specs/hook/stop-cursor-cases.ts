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

import { mkdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';

import { canonicalizePath } from '@/core/io/fs-utils.ts';

import { readStatsEvents } from '../../../_common/stats-helpers.ts';
import { readAnalysisEvents } from '../../../_common/telemetry-helpers.ts';
import type { CliResult, TestHarness } from '../../harness';
import type { SqaaResponseConfig } from '../../harness/fake-sonarqube-server.ts';
import { parseSqaaRequestBody } from '../analyze/sqaa-request-helpers.ts';
import { git, initGitRepo } from './git-test-helpers.ts';

const OVERSIZED_BYTES = 10 * 1024 * 1024 + 1;

export interface CursorStopTestContext {
  harness: TestHarness;
  response: SqaaResponseConfig;
  serverUrl: string;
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

  function pauseAnalysis() {
    const received = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    context.response.beforeSqaaResponse = () => {
      received.resolve();
      return release.promise;
    };
    return { inFlight: received.promise, release: release.resolve };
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
    }, 15000);

    it('skips analysis and telemetry when discovery makes the first project ineligible', async () => {
      const { harness } = context;
      const remote = 'https://github.com/example/remote-bound.git';
      rmSync(harness.cwd.file('sonar-project.properties').path);
      git(['remote', 'add', 'origin', remote], harness.cwd.path);
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withGitRemoteBinding(remote, 'project', () =>
          harness.cwd.writeFile('.gitignore', 'new.ts\n'),
        )
        .withSqaaResponse(context.response)
        .start();
      harness.withAuth(server.baseUrl(), 'test-token', 'org');
      harness.state().withTelemetryEnabled();
      harness.cwd.writeFile('src/new.ts', BAD);
      await cursorEdit(harness.cwd.file('src/new.ts').path);
      expectSilentStop(await invokeCursor());
      const paths = server.getRecordedRequests().map(({ path }) => path);
      expect(paths).toContain('/api/components/search_projects');
      expect(paths.some((path) => path.endsWith('/analyses'))).toBe(false);
      expect(readAnalysisEvents(harness.sonarUserHome.path)).toEqual([]);
      expect(readStatsEvents(harness.sonarUserHome.path)).toEqual([]);
    }, 15000);

    it('makes no analysis request on a read-only turn in a dirty checkout', async () => {
      context.harness.cwd.writeFile('src/tracked.ts', GOOD);
      context.harness.cwd.writeFile('src/unrelated.ts', BAD);
      const result = await invokeCursor();
      expect(analyses()).toHaveLength(0);
      expect(result.stdout).toBe('');
    }, 15000);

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
      expect(analyses().map(({ body }) => parseSqaaRequestBody(body))).toMatchObject([
        {
          branchName: 'branch-b',
          projectKey: 'linked',
          analysisDepth: 'DEEP',
          files: [{ path: 'src/new.ts', content: GOOD }],
        },
      ]);
    }, 15000);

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
    }, 15000);

    it('emits findings for a configured repo when another edited workspace repo has no project', async () => {
      const unconfigured = join(dirname(context.harness.cwd.path), 'unconfigured');
      mkdirSync(unconfigured, { recursive: true });
      initGitRepo(unconfigured);
      const otherFile = join(unconfigured, 'notes.ts');
      writeFileSync(otherFile, BAD);
      git(['add', 'notes.ts'], unconfigured);
      git(['commit', '-m', 'initial'], unconfigured);
      context.harness.cwd.writeFile('src/new.ts', BAD);
      await cursorEdit(context.harness.cwd.file('src/new.ts').path);
      await cursorEdit(otherFile);
      const result = await invokeCursor({
        workspace_roots: [context.harness.cwd.path, unconfigured],
      });
      expectCursorContinuation(result);
      expect(analyses()).toHaveLength(1);
      expect(readCursorState()).toEqual({ count: 1, locks: 0, successful: 1 });
    }, 15000);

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
    }, 15000);

    it('deduplicates edits, isolates sessions, and preserves retry counts and late edits across concurrent stops', async () => {
      const file = context.harness.cwd.file('src/new.ts').path;
      const lateFile = context.harness.cwd.file('src/late.ts').path;
      context.harness.cwd.writeFile('src/new.ts', `${BAD}// attempt 1\n`);
      context.harness.cwd.writeFile('src/late.ts', BAD);
      await cursorEdit(file, { generation_id: 'gen-1' });
      await cursorEdit(file, { generation_id: 'gen-1' });
      await cursorEdit(context.harness.cwd.file('src/tracked.ts').path, { sessionId: 'other' });
      const { inFlight, release } = pauseAnalysis();
      // Start at analysis_count = 0 so the overlapping stop is blocked by the generation lock,
      // not by ANALYSIS_LIMIT, even after a late edit changes the fingerprint.
      const first = invokeCursor({ generation_id: 'gen-1' });
      await inFlight;
      await cursorEdit(lateFile, { generation_id: 'gen-1' });
      expectSilentStop(await invokeCursor({ generation_id: 'gen-1' }));
      expect(analyses()).toHaveLength(1);
      release();
      expectCursorContinuation(await first);
      expect(readCursorState()).toEqual({ count: 1, locks: 0, successful: 1 });
      expect(
        withDb((db) =>
          db
            .query<{ path: string }, [string]>(
              'SELECT path FROM vortex_turn_edits WHERE generation_id = ?',
            )
            .all('gen-1'),
        ),
      ).toEqual([{ path: lateFile }]);
      context.response.beforeSqaaResponse = undefined;
      for (const attempt of [2, 3]) {
        context.harness.cwd.writeFile('src/new.ts', `${BAD}// attempt ${attempt}\n`);
        await cursorEdit(file, { generation_id: `gen-${attempt}` });
        expectCursorContinuation(await invokeCursor({ generation_id: `gen-${attempt}` }));
      }
      expect(readCursorState()).toEqual({ count: 3, locks: 0, successful: 3 });
      context.harness.cwd.writeFile('src/new.ts', `${BAD}// attempt 4\n`);
      await cursorEdit(file, { generation_id: 'gen-4' });
      expectSilentStop(await invokeCursor({ generation_id: 'gen-4' }));
      await invokeCursor({ sessionId: 'other' });
      expect(analyses()).toHaveLength(4);
    }, 30000);

    it('excludes ignored, missing, binary, oversized and external paths', async () => {
      context.harness.cwd.writeFile('.gitignore', 'ignored.ts');
      context.harness.cwd.writeFile('ignored.ts', BAD);
      context.harness.cwd.writeFile('binary.ts', 'abc\0xyz');
      context.harness.cwd.writeFile('big.ts', 'a');
      truncateSync(context.harness.cwd.file('big.ts').path, OVERSIZED_BYTES);
      initGitRepo(context.harness.userHome.path);
      context.harness.userHome.writeFile('other.ts', BAD);
      git(['add', 'other.ts'], context.harness.userHome.path);
      git(['commit', '-m', 'unrelated repository'], context.harness.userHome.path);
      symlinkSync(
        context.harness.userHome.path,
        context.harness.cwd.file('outside').path,
        'junction',
      );
      for (const name of ['ignored.ts', 'missing.ts', 'binary.ts', 'big.ts', 'outside/other.ts']) {
        await cursorEdit(context.harness.cwd.file(name).path);
      }
      await cursorEdit(context.harness.userHome.file('other.ts').path);
      await cursorEdit('src/tracked.ts');
      await cursorEdit(context.harness.cwd.file('src/tracked.ts').path, {
        generation_id: undefined,
      });
      expectSilentStop(await invokeCursor());
      expect(analyses()).toHaveLength(0);
    }, 30000);

    it('discards stale findings, preserves in-flight re-edits, ignores unrelated changes and caches by worktree', async () => {
      const file = context.harness.cwd.file('src/new.ts').path;
      writeFileSync(file, GOOD);
      await cursorEdit(file);
      context.response.beforeSqaaResponse = async () => {
        await writeFile(file, BAD);
        await cursorEdit(file);
      };
      expectSilentStop(await invokeCursor());
      expect(readCursorState().successful).toBe(0);
      context.response.beforeSqaaResponse = () =>
        writeFile(context.harness.cwd.file('other.ts').path, BAD);
      // The in-flight second afterFileEdit bumped the row revision, so cleanup kept it for retry.
      expectCursorContinuation(await invokeCursor());
      await cursorEdit(file);
      expectSilentStop(await invokeCursor());
      const linked = join(dirname(context.harness.cwd.path), 'linked');
      git(['worktree', 'add', '-b', 'branch-b', linked], context.harness.cwd.path);
      writeFileSync(join(linked, 'src/new.ts'), BAD);
      await cursorEdit(join(linked, 'src/new.ts'));
      expectCursorContinuation(await invokeCursor());
      expect(analyses()).toHaveLength(3);
    }, 30000);

    it('deduplicates concurrent stops on identical files across separate conversations', async () => {
      const file = context.harness.cwd.file('src/new.ts').path;
      writeFileSync(file, BAD);
      await cursorEdit(file, { sessionId: 'conv-a', generation_id: 'gen-a' });
      await cursorEdit(file, { sessionId: 'conv-b', generation_id: 'gen-b' });
      const { inFlight, release } = pauseAnalysis();
      const first = invokeCursor({ sessionId: 'conv-a', generation_id: 'gen-a' });
      await inFlight;
      expectSilentStop(await invokeCursor({ sessionId: 'conv-b', generation_id: 'gen-b' }));
      expect(analyses()).toHaveLength(1);
      release();
      expectCursorContinuation(await first);
      expect(analyses()).toHaveLength(1);
      expect(readCursorState('conv-a')).toEqual({ count: 1, locks: 0, successful: 1 });
    }, 30000);

    it('revalidates worktree ownership without cache before uploading and before emitting findings', async () => {
      const replaceWithUnrelatedRepo = (dir: string, branch: string, content: string) => {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        initGitRepo(dir);
        git(['checkout', '-b', branch], dir);
        writeFileSync(join(dir, 'sonar-project.properties'), 'sonar.projectKey=replacement\n');
        mkdirSync(join(dir, 'src'), { recursive: true });
        writeFileSync(join(dir, 'src/new.ts'), content);
        git(['add', '.'], dir);
        git(['commit', '-m', 'replacement'], dir);
      };

      // Case 1: second worktree is replaced while the first worktree is being analyzed — must not upload it.
      const secondTree = await editBothWorktrees();
      context.response.beforeSqaaResponse = () => {
        replaceWithUnrelatedRepo(secondTree, 'branch-b', `${BAD}// unrelated repo\n`);
        return Promise.resolve();
      };
      expectSilentStop(await invokeCursor());
      expect(analyses()).toHaveLength(1);
      expect(readCursorState()).toEqual({ count: 0, locks: 0, successful: 0 });

      // Case 2: the analyzed linked worktree is replaced mid-request with identical branch and content —
      // uncached refresh must detect ownership loss and suppress findings.
      const linked = join(dirname(context.harness.cwd.path), 'third-tree');
      git(['worktree', 'add', '-b', 'branch-c', linked], context.harness.cwd.path);
      const linkedFile = join(linked, 'src/new.ts');
      writeFileSync(linkedFile, BAD);
      await cursorEdit(linkedFile, { generation_id: 'gen-refresh' });
      context.response.beforeSqaaResponse = () => {
        replaceWithUnrelatedRepo(linked, 'branch-c', BAD);
        return Promise.resolve();
      };
      expectSilentStop(await invokeCursor({ generation_id: 'gen-refresh' }));
      expect(analyses()).toHaveLength(2);
      expect(readCursorState()).toEqual({ count: 0, locks: 0, successful: 0 });

      // Case 3: an edited file in the second worktree becomes ineligible (symlink to ignored file
      // on POSIX, or newly gitignored on Windows) while the first worktree is in flight — must not upload it.
      const fourthTree = join(dirname(context.harness.cwd.path), 'fourth-tree');
      git(['worktree', 'add', '-b', 'branch-d', fourthTree], context.harness.cwd.path);
      writeFileSync(join(fourthTree, '.gitignore'), 'ignored-secret.ts\n');
      const secretFile = join(fourthTree, 'ignored-secret.ts');
      writeFileSync(secretFile, 'export const secret = "do-not-upload";\n');
      const fourthFile = join(fourthTree, 'src/new.ts');
      writeFileSync(fourthFile, BAD);
      context.harness.cwd.writeFile('src/new.ts', `${BAD}// case 3\n`);
      await cursorEdit(context.harness.cwd.file('src/new.ts').path, { generation_id: 'gen-sym' });
      await cursorEdit(fourthFile, { generation_id: 'gen-sym' });
      context.response.beforeSqaaResponse = () => {
        if (process.platform === 'win32') {
          writeFileSync(join(fourthTree, '.gitignore'), 'ignored-secret.ts\nsrc/new.ts\n');
        } else {
          rmSync(fourthFile);
          symlinkSync(secretFile, fourthFile);
        }
        return Promise.resolve();
      };
      expectSilentStop(await invokeCursor({ generation_id: 'gen-sym' }));
      expect(analyses()).toHaveLength(3);
      expect(readCursorState()).toEqual({ count: 0, locks: 0, successful: 0 });
    }, 30000);

    it('preserves the full analyzed-file count while listing only files with issues', async () => {
      context.harness.cwd.writeFile('src/bad.ts', BAD);
      context.harness.cwd.writeFile('src/clean.ts', GOOD);
      await cursorEdit(context.harness.cwd.file('src/bad.ts').path);
      await cursorEdit(context.harness.cwd.file('src/clean.ts').path);
      const result = await invokeCursor();
      const message = JSON.parse(result.stdout).followup_message;
      expect(message).toContain('src/bad.ts');
      expect(message).not.toContain('src/clean.ts');
      expect(message).toContain('2 files analyzed · 1 with issues · 1 issue found');
    }, 15000);

    it('revalidates file eligibility between projects in a monorepo worktree before uploading', async () => {
      context.harness.state().withTelemetryEnabled();
      context.harness.cwd.writeFile('packages/app-a/src/a.ts', BAD);
      context.harness.cwd.writeFile('packages/app-b/src/b.ts', BAD);
      context.harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          projects: [
            {
              path: 'packages/app-a',
              projectKey: 'app-a',
              serverUrl: context.serverUrl,
              organization: 'org',
            },
            {
              path: 'packages/app-b',
              projectKey: 'app-b',
              serverUrl: context.serverUrl,
              organization: 'org',
            },
          ],
        }),
      );
      context.harness.cwd.writeFile('.gitignore', 'ignored-secret.ts\n');
      const secretFile = context.harness.cwd.file('ignored-secret.ts').path;
      writeFileSync(secretFile, 'export const secret = "do-not-upload";\n');
      const fileA = context.harness.cwd.file('packages/app-a/src/a.ts').path;
      const fileB = context.harness.cwd.file('packages/app-b/src/b.ts').path;

      const mutations: Array<{ name: string; mutate: () => void; restore: () => void }> = [
        {
          name: 'gitignored',
          mutate: () =>
            context.harness.cwd.writeFile(
              '.gitignore',
              'ignored-secret.ts\npackages/app-b/src/b.ts\n',
            ),
          restore: () => context.harness.cwd.writeFile('.gitignore', 'ignored-secret.ts\n'),
        },
        {
          name: 'binary',
          mutate: () => writeFileSync(fileB, 'abc\0xyz'),
          restore: () => writeFileSync(fileB, BAD),
        },
        ...(process.platform === 'win32'
          ? []
          : [
              {
                name: 'symlink',
                mutate: () => {
                  rmSync(fileB);
                  symlinkSync(secretFile, fileB);
                },
                restore: () => {
                  rmSync(fileB);
                  writeFileSync(fileB, BAD);
                },
              },
            ]),
      ];

      let expectedAnalyses = 0;
      for (const { name, mutate, restore } of mutations) {
        context.harness.cwd.writeFile('packages/app-a/src/a.ts', `${BAD}// ${name}\n`);
        context.harness.cwd.writeFile('packages/app-b/src/b.ts', BAD);
        await cursorEdit(fileA, { generation_id: `gen-mono-${name}` });
        await cursorEdit(fileB, { generation_id: `gen-mono-${name}` });
        context.response.beforeSqaaResponse = () => {
          mutate();
          return Promise.resolve();
        };
        expectSilentStop(await invokeCursor({ generation_id: `gen-mono-${name}` }));
        expectedAnalyses += 1;
        expect(analyses()).toHaveLength(expectedAnalyses);
        expect(parseSqaaRequestBody(analyses().at(-1)?.body).projectKey).toBe('app-a');
        expect(readCursorState()).toEqual({ count: 0, locks: 0, successful: 0 });
        restore();
      }
      const events = readAnalysisEvents(context.harness.sonarUserHome.path);
      expect(events).toHaveLength(expectedAnalyses);
      for (const event of events) {
        expect(event.event_payload).toMatchObject({ findings_count: 1, failures_count: 0 });
      }
      const stats = readStatsEvents(context.harness.sonarUserHome.path);
      expect(stats).toHaveLength(expectedAnalyses);
      for (const event of stats) expect(event.parsedDetails.findingsCount).toBe(1);
    }, 30000);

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
    }, 15000);
  });
}
