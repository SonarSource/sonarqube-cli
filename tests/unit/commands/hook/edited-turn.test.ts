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

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { SqaaAnalysisClient } from '@/commands/analyze/sqaa-analysis-client.ts';
import { analyzeEditedTurn } from '@/commands/hook/agent-stop/analysis.ts';
import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import * as config from '@/core/config-constants.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';
import * as projectInfo from '@/core/project-discovery/project-info.ts';
import { resetProjectUuidContextForTests } from '@/core/telemetry/project-uuid.ts';
import { readAnalysisCounter, withAnalysisState } from '@/core/vortex/deep-analysis/db.ts';
import {
  clearTurnEdits,
  readTurnEdits,
  recordTurnEdit,
} from '@/core/vortex/deep-analysis/turn-edits.ts';

import { discoveredProjects, projectMapping } from '../../../_common/discovered-projects.ts';
import { FakeConsole } from '../../../_common/fake-console.ts';
import { mockAuthResolver } from '../../../_common/mock-auth-resolver.ts';
import { commitFile, git, initGitRepo } from '../../../integration/specs/hook/git-test-helpers.ts';

const session = { agent: 'test-agent', session_id: 'chat' };
const turn = { sessionId: session.session_id, generationId: 'generation' };
const findings = {
  id: 'analysis',
  issues: [{ id: 'issue', rule: 'ts:S1', message: 'Fix this', filePath: 'bad.ts' }],
};
const mockAnalysis = () =>
  spyOn(SqaaAnalysisClient.prototype, 'createAnalysis').mockResolvedValue(findings);

describe('edited turn completion', () => {
  let root: string;
  let main: string;
  let linked: string;
  let ctx: CommandInvocationContext;
  let analyze: ReturnType<typeof mockAnalysis>;
  let discover: ReturnType<typeof spyOn>;
  let dbPath: ReturnType<typeof spyOn>;
  let auth: ReturnType<typeof mockAuthResolver>;

  beforeEach(() => {
    root = canonicalizePath(mkdtempSync(join(tmpdir(), 'edited-turn-')));
    main = join(root, 'a');
    linked = join(root, 'b');
    initGitRepo(main);
    commitFile(main, 'bad.ts', 'original');
    git(['worktree', 'add', '-b', 'branch-b', linked], main);
    dbPath = spyOn(config, 'getVortexAnalysisDbPath').mockReturnValue(join(root, 'db'));
    auth = mockAuthResolver(
      new ResolvedAuth({
        token: 'test',
        source: 'state',
        serverUrl: 'https://sonarcloud.io',
        orgKey: 'myorg',
        connectionType: 'cloud',
      }),
    );
    ctx = new CommandInvocationContext(new FakeConsole(), undefined, auth.runtime);
    discover = spyOn(projectInfo, 'discoverProjects').mockImplementation((dir) =>
      Promise.resolve(discoveredProjects(projectMapping('project', dir))),
    );
    analyze = mockAnalysis();
  });

  afterEach(() => {
    analyze.mockRestore();
    discover.mockRestore();
    auth.resolveAuthSpy.mockRestore();
    dbPath.mockRestore();
    resetProjectUuidContextForTests();
    rmSync(root, { recursive: true, force: true });
  });

  function edit(dir: string, content: string, name = 'bad.ts') {
    const path = join(dir, name);
    writeFileSync(path, content);
    recordTurnEdit(session, turn.generationId, path);
  }
  const stop = (skipAnalysisReason?: string) =>
    analyzeEditedTurn(ctx, session, { ...turn, workspaceRoots: [main], skipAnalysisReason });
  const count = () => withAnalysisState((db) => readAnalysisCounter(db, session)?.analysis_count);

  it('skips empty and aborted turns without resolving credentials', async () => {
    expect(await stop()).toBeNull();
    edit(main, 'dirty');
    expect(await stop('aborted')).toBeNull();
    expect(await stop()).toBeNull();
    expect(auth.resolveAuthSpy).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
  }, 30_000);

  it('groups only files with issues and counts both worktrees as one attempt', async () => {
    edit(main, 'one');
    edit(main, 'clean', 'clean.ts');
    edit(linked, 'two');
    const result = await stop();
    expect(result?.findings).toContain(`Worktree ${main}`);
    expect(result?.findings).toContain(`Worktree ${linked} (branch branch-b)`);
    expect(result?.findings).not.toContain('clean.ts');
    expect(analyze.mock.calls.map(([request]) => request.analysisDepth)).toEqual(['DEEP', 'DEEP']);
    expect(count()).toBe(1);
    expect(readTurnEdits(session, turn.generationId)).toEqual([]);
    expect(await stop()).toBeNull();
    expect(analyze).toHaveBeenCalledTimes(2);
  }, 30_000);

  it('drops the entire follow-up on a later error and permits a fresh retry', async () => {
    edit(main, 'one');
    edit(linked, 'two');
    analyze.mockResolvedValueOnce(findings).mockResolvedValueOnce({
      ...findings,
      errors: [{ code: 'INTERNAL_ERROR', message: 'failed' }],
    });
    expect(await stop()).toBeNull();
    expect(count()).toBe(0);
    edit(main, 'one');
    edit(linked, 'two');
    expect((await stop())?.findings).toContain('Fix this');
    expect(analyze).toHaveBeenCalledTimes(4);
  }, 30_000);

  it('stops before submitting a second worktree if the turn was discarded', async () => {
    edit(main, 'one');
    edit(linked, 'two');
    analyze.mockImplementationOnce(() => {
      clearTurnEdits(session, turn.generationId);
      return Promise.resolve(findings);
    });
    expect(await stop()).toBeNull();
    expect(analyze).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('preserves re-edits during analysis and caches only the stable result', async () => {
    edit(main, 'before');
    analyze.mockImplementationOnce(async () => {
      edit(main, 'after');
      expect(await stop()).toBeNull();
      return findings;
    });
    expect(await stop()).toBeNull();
    expect(readTurnEdits(session, turn.generationId)).toHaveLength(1);
    expect((await stop())?.findings).toContain('Fix this');
    edit(main, 'after');
    expect(await stop()).toBeNull();
    expect(analyze).toHaveBeenCalledTimes(2);
  }, 30_000);

  it('drops results for content changed without an edit notification', async () => {
    edit(main, 'before');
    analyze.mockImplementationOnce(() => {
      writeFileSync(join(main, 'bad.ts'), 'after');
      return Promise.resolve(findings);
    });
    expect(await stop()).toBeNull();
    expect(count()).toBe(0);
  }, 30_000);
});
