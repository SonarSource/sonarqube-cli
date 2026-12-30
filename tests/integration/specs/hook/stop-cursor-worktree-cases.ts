/*
 * SonarQube CLI
 * Copyright (C) 2026 SonarSource Sàrl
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

import { unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { expect, it } from 'bun:test';

import { SQAA_MAX_FILE_BYTES } from '@/commands/analyze/sqaa-changeset.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';

import { readAnalysisEvents, readCommandEvents } from '../../../_common/telemetry-helpers.ts';
import type { CliResult, RecordedRequest, TestHarness } from '../../harness';
import type { SqaaResponseConfig } from '../../harness/fake-sonarqube-server.ts';
import { parseSqaaRequestBody } from '../analyze/sqaa-request-helpers.ts';
import { commitFile, git, initGitRepo, stageFile } from './git-test-helpers.ts';

interface CursorWorktreeContext {
  harness: TestHarness;
  response: SqaaResponseConfig;
  serverUrl: () => string;
  edit: (path: string) => Promise<void>;
  invoke: (extra?: Record<string, unknown>) => Promise<CliResult>;
  readState: () => { count?: number; locks?: number; successful?: number };
  expectSilentStop: (result: CliResult) => void;
  analyses: () => RecordedRequest[];
  BAD: string;
  GOOD: string;
}

export function registerCursorWorktreeTests(context: CursorWorktreeContext) {
  const { edit, invoke, readState, expectSilentStop, analyses, BAD, GOOD } = context;

  function expectSingleFileAnalysis(projectKey: string, path: string, content: string) {
    const requests = analyses();
    expect(requests).toHaveLength(1);
    const request = parseSqaaRequestBody(requests[0].body);
    expect(request).toMatchObject({ projectKey, analysisDepth: 'DEEP' });
    expect(request.files).toEqual([expect.objectContaining({ path, content })]);
    return request;
  }

  async function editBothWorktrees() {
    const linked = join(dirname(context.harness.cwd.path), 'second tree');
    git(['worktree', 'add', '-b', 'topic-b', linked], context.harness.cwd.path);
    for (const root of [context.harness.cwd.path, linked]) {
      const path = join(root, 'src/new.ts');
      writeFileSync(path, BAD);
      await edit(path);
    }
    return linked;
  }

  it('makes no analysis request on a read-only turn in a dirty checkout', async () => {
    context.harness.cwd.writeFile('src/tracked.ts', GOOD);
    context.harness.cwd.writeFile('src/unrelated.ts', BAD);
    expectSilentStop(await invoke());
    expect(analyses()).toHaveLength(0);
  }, 30_000);

  it('analyzes only the eligible edit in the linked worktree, even after a commit', async () => {
    const linked = join(dirname(context.harness.cwd.path), 'linked');
    git(['worktree', 'add', '-b', 'topic-b', linked], context.harness.cwd.path);
    context.harness.cwd.writeFile('src/unrelated.ts', BAD);
    writeFileSync(join(linked, 'sonar-project.properties'), 'sonar.projectKey=linked\n');
    const file = 'src/work[1].ts';
    stageFile(linked, file, GOOD);
    await edit(join(linked, file));
    git(['commit', '-m', 'turn'], linked);

    const src = join(linked, 'src');
    for (const name of ['ignored.ts', 'binary.ts', 'large.ts', 'deleted.ts']) {
      const path = join(src, name);
      writeFileSync(path, BAD);
      await edit(path);
    }
    writeFileSync(join(src, '.gitignore'), 'ignored.ts\n');
    writeFileSync(join(src, 'binary.ts'), 'binary\0data');
    writeFileSync(join(src, 'large.ts'), 'x'.repeat(SQAA_MAX_FILE_BYTES + 1));
    unlinkSync(join(src, 'deleted.ts'));

    context.response.issues = [];
    expectSilentStop(await invoke());
    const request = expectSingleFileAnalysis('linked', file, GOOD);
    expect(request.branchName).toBe('topic-b');
  }, 30_000);

  it('separates identical paths in two worktrees and counts one follow-up', async () => {
    const linked = await editBothWorktrees();
    const result = await invoke();
    const message = JSON.parse(result.stdout).followup_message;
    expect(message).toContain('Fix only the listed files');
    expect(message).toContain(canonicalizePath(context.harness.cwd.path));
    expect(message).toContain(canonicalizePath(linked));
    expect(message).toContain('topic-b');
    expect(message.match(/Use Number.isNaN/g)).toHaveLength(2);
    expect(analyses()).toHaveLength(2);
    expect(readState()).toEqual({ count: 1, locks: 0, successful: 1 });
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
    expectSilentStop(await invoke());
    expect(analyses()).toHaveLength(2);
    expect(readState()).toEqual({ count: 0, locks: 0, successful: 0 });
  }, 30_000);

  it.each(['a-unconfigured', 'z-unconfigured'])(
    'keeps mapped findings alongside %s',
    async (name) => {
      const { cwd } = context.harness;
      const other = join(dirname(cwd.path), name);
      initGitRepo(other);
      commitFile(other, 'new.ts', BAD);
      await edit(cwd.file('src/tracked.ts').path);
      await edit(join(other, 'new.ts'));
      const result = await invoke({ workspace_roots: [cwd.path, other] });
      expect(result.exitCode).toBe(0);
      const message = JSON.parse(result.stdout).followup_message;
      expect(message).toContain('src/tracked.ts');
      expect(message).not.toContain('unconfigured');
      expectSingleFileAnalysis('project', 'src/tracked.ts', BAD);
      expect(readState()).toEqual({ count: 1, locks: 0, successful: 1 });
    },
    30_000,
  );

  it.each([false, true])(
    'analyzes and counts only files owned by the active connection (owned edit: %j)',
    async (owned) => {
      const { cwd, sonarUserHome } = context.harness;
      context.harness.state().withTelemetryEnabled();
      const serverUrl = context.serverUrl();
      git(['rm', 'sonar-project.properties'], cwd.path);
      const projects = [
        { serverUrl, organization: 'org', projectKey: 'p', path: 'src' },
        { serverUrl, organization: 'other-org', projectKey: 'other', path: 'src/other' },
      ];
      cwd.writeFile('.sonar-config.json', JSON.stringify({ projects }));
      for (const file of ['unmapped.ts', 'src/other/foreign.ts']) {
        cwd.writeFile(file, BAD);
        await edit(cwd.file(file).path);
      }
      if (owned) await edit(cwd.file('src/tracked.ts').path);
      const result = await invoke();
      const expected = owned ? 1 : 0;
      expect(analyses()).toHaveLength(expected);
      expect(readAnalysisEvents(sonarUserHome.path)).toHaveLength(expected);
      expect(readCommandEvents(sonarUserHome.path).at(-1)?.event_payload.target_project_count).toBe(
        expected,
      );
      expect(readState()).toEqual({ count: expected, locks: 0, successful: expected });
      if (!owned) return expectSilentStop(result);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).followup_message).toContain('src/tracked.ts');
      expectSingleFileAnalysis('p', 'tracked.ts', BAD);
    },
    30_000,
  );
}
