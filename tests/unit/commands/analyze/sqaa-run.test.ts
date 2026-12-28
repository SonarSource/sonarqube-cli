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

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import * as telemetry from '@/commands/analyze/sqaa-analysis-telemetry.ts';
import { SQAA_MAX_FILE_BYTES } from '@/commands/analyze/sqaa-changeset.ts';
import {
  runPreparedSqaaAnalysis,
  runSqaaAnalysis,
  runSqaaGroups,
} from '@/commands/analyze/sqaa-run.ts';
import type { PreparedSqaaRun, SqaaProjectFiles } from '@/commands/analyze/sqaa-types.ts';
import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';
import { DiscoveredProjects } from '@/core/project-discovery/project-discovery-result.ts';
import * as projectInfo from '@/core/project-discovery/project-info.ts';
import type { SonarConnection } from '@/core/server/connection.ts';
import { SqaaForbiddenError } from '@/core/server/errors.ts';
import { SonarHttpClient } from '@/core/server/http-client.ts';
import { resetProjectUuidContextForTests } from '@/core/telemetry/project-uuid.ts';

import * as sqaaApi from '../../../../src/commands/analyze/sqaa-api.ts';
import { FakeConsole } from '../../../_common/fake-console.ts';
import { commitFile, git, initGitRepo } from '../../../integration/specs/hook/git-test-helpers.ts';

const CONNECTION: SonarConnection = {
  auth: new ResolvedAuth({
    token: 't',
    serverUrl: 'https://sonarcloud.io',
    orgKey: 'org',
    connectionType: 'cloud',
    source: 'state',
  }),
  httpClient: new SonarHttpClient('https://sonarcloud.io', 't'),
};

function groupOf(projectKey: string, file: string): SqaaProjectFiles {
  return {
    projectKey,
    files: [
      {
        absolutePath: `/repo/${projectKey}/${file}`,
        displayPath: `${projectKey}/${file}`,
        serverPath: file,
      },
    ],
  };
}

const RUN = {
  branch: undefined,
  wireDepth: undefined,
  displayDepth: 'STANDARD' as const,
  console: new FakeConsole(),
};

describe('runSqaaGroups', () => {
  let fetchSpy: ReturnType<typeof spyOn>;
  let readSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    fetchSpy = spyOn(sqaaApi, 'fetchChunkWith413Split');
    readSpy = spyOn(sqaaApi, 'readSqaaFileContent').mockReturnValue('x');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    readSpy.mockRestore();
  });

  function succeedPerFile(): void {
    fetchSpy.mockImplementation((_connection: unknown, _key: unknown, files: unknown[]) =>
      Promise.resolve({
        parts: [{ response: { issues: [], errors: null }, files }],
        groupErrors: [],
      }),
    );
  }

  it('analyzes each project in order against its own project key and merges the results', async () => {
    succeedPerFile();

    const tally = await runSqaaGroups(
      [groupOf('app-a', 'x.ts'), groupOf('app-b', 'y.ts')],
      CONNECTION,
      { ...RUN, silent: true },
    );

    expect(fetchSpy.mock.calls.map((call: unknown[]) => call[1] as string)).toEqual([
      'app-a',
      'app-b',
    ]);
    expect(tally.allResults.map((r) => r.filePath)).toEqual(['app-a/x.ts', 'app-b/y.ts']);
  });

  it('labels each project, with its position out of the total, on the live progress', async () => {
    succeedPerFile();
    const chunks: string[] = [];
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      await runSqaaGroups([groupOf('app-a', 'x.ts'), groupOf('app-b', 'y.ts')], CONNECTION, {
        ...RUN,
        silent: false,
        isTTY: true,
      });
    } finally {
      writeSpy.mockRestore();
    }

    const output = chunks.join('');
    expect(output).toContain('Project 1/2 · app-a');
    expect(output).toContain('Project 2/2 · app-b');
    expect(output.indexOf('Project 1/2')).toBeLessThan(output.indexOf('Project 2/2'));
  });

  it('does not label a run that covers one project', async () => {
    succeedPerFile();
    const chunks: string[] = [];
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      await runSqaaGroups([groupOf('app-a', 'x.ts')], CONNECTION, {
        ...RUN,
        silent: false,
        isTTY: true,
      });
    } finally {
      writeSpy.mockRestore();
    }

    expect(chunks.join('')).not.toContain('Project 1/1');
  });

  it('stops at a global error instead of moving on to the next project', async () => {
    fetchSpy.mockRejectedValue(new SqaaForbiddenError());

    const tally = await runSqaaGroups(
      [groupOf('app-a', 'x.ts'), groupOf('app-b', 'y.ts')],
      CONNECTION,
      { ...RUN, silent: true },
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(tally.globalError).toBeInstanceOf(SqaaForbiddenError);
  });

  it.each([undefined, 'override'])(
    'scopes edited files to the worktree with branch override %s',
    async (override) => {
      const root = canonicalizePath(fs.mkdtempSync(join(tmpdir(), 'sqaa-scoped-')));
      const main = join(root, 'main');
      const cwd = join(root, 'linked');
      const projectRoot = join(cwd, 'app');
      const tracked = join(projectRoot, 'tracked.ts');
      const fresh = join(projectRoot, 'file[1].ts');
      const discover = spyOn(projectInfo, 'discoverProjects').mockResolvedValue(
        new DiscoveredProjects(cwd, [
          {
            projectRoot,
            projectKey: 'linked-app',
            serverUrl: CONNECTION.auth.serverUrl,
            organization: CONNECTION.auth.orgKey,
          },
        ]),
      );
      try {
        initGitRepo(main);
        fs.mkdirSync(join(main, 'app'));
        commitFile(main, 'app/tracked.ts', 'committed');
        git(['worktree', 'add', '-b', 'feature/linked', cwd], main);
        const outside = join(main, 'app/tracked.ts');
        fs.writeFileSync(outside, 'unrelated');
        fs.writeFileSync(fresh, 'new');
        fs.writeFileSync(join(cwd, '.gitignore'), 'ignored.ts');
        const excluded = ['ignored.ts', 'binary.ts', 'large.ts', 'missing.ts', 'link.ts'].map(
          (name) => join(projectRoot, name),
        );
        const [ignored, binary, large, , link] = excluded;
        fs.writeFileSync(ignored, 'ignored');
        fs.writeFileSync(binary, 'binary\0data');
        fs.writeFileSync(large, '');
        fs.truncateSync(large, SQAA_MAX_FILE_BYTES + 1);
        if (process.platform !== 'win32') fs.symlinkSync(outside, link);
        succeedPerFile();
        readSpy.mockImplementation((file: string) => fs.readFileSync(file, 'utf8'));
        const editedFiles = [outside, tracked, fresh, tracked, ...excluded];
        const alias = process.platform === 'win32' || override ? undefined : join(root, 'alias');
        if (alias) fs.symlinkSync(cwd, alias);
        const pending = runSqaaAnalysis(
          { cwd: alias ?? cwd, editedFiles, branch: override, forcedDepth: 'DEEP' },
          CONNECTION,
          { console: RUN.console, format: 'json' },
        );
        // Retarget the alias while Git is listing files in the original worktree.
        if (alias) {
          fs.symlinkSync(main, join(root, 'replacement'));
          fs.renameSync(join(root, 'replacement'), alias);
        }
        const run = await pending;
        expect(run?.prepared.repoRoot).toBe(cwd);
        expect(discover.mock.calls[0][0]).toBe(cwd);
        expect(run?.prepared.files.displayPaths).toEqual(['app/tracked.ts', 'app/file[1].ts']);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const [, key, files, branch, , , depth] = fetchSpy.mock.calls[0];
        expect([key, branch, depth]).toEqual(['linked-app', override ?? 'feature/linked', 'DEEP']);
        expect(files).toEqual([
          { absolutePath: tracked, relativePath: 'tracked.ts', content: 'committed' },
          { absolutePath: fresh, relativePath: 'file[1].ts', content: 'new' },
        ]);
        expect(
          await runSqaaAnalysis({ cwd, editedFiles: [outside, ...excluded] }, CONNECTION, RUN),
        ).toBeNull();
        expect(discover).toHaveBeenCalledTimes(1);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        discover.mockRestore();
        resetProjectUuidContextForTests();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([0, 1])(
    'cancels after %i projects and accounts only for completed work',
    async (completed) => {
      succeedPerFile();
      const projects = [groupOf('app-a', 'x.ts'), groupOf('app-b', 'y.ts')];
      const prepared: PreparedSqaaRun = {
        connection: CONNECTION,
        mode: 'edited-files',
        branch: 'feature/linked',
        displayBase: '/repo',
        ignored: [],
        displayDepth: 'DEEP',
        wireDepth: 'DEEP',
        files: {
          projects,
          displayProjects: [],
          displayPaths: projects.map((project) => project.files[0].displayPath),
        },
      };
      const record = spyOn(telemetry, 'recordSqaaAnalysisTelemetry').mockImplementation(
        () => undefined,
      );
      try {
        const checked: string[] = [];
        const run = await runPreparedSqaaAnalysis(prepared, {
          console: RUN.console,
          format: 'json',
          telemetryCtx: new CommandInvocationContext(RUN.console),
          telemetryCallerCommand: telemetry.SQAA_AGENT_STOP_CALLER_COMMAND,
          beforeProject: (files) => {
            checked.push(files[0].absolutePath);
            return Promise.resolve(checked.length <= completed);
          },
        });
        expect(run).toBeNull();
        expect(checked).toEqual(['/repo/app-a/x.ts', '/repo/app-b/y.ts'].slice(0, completed + 1));
        expect(readSpy).toHaveBeenCalledTimes(completed);
        expect(fetchSpy).toHaveBeenCalledTimes(completed);
        expect(record).toHaveBeenCalledTimes(completed);
        if (completed) {
          const tally = record.mock.calls[0][3];
          expect(tally.totalFailures).toBe(0);
          expect(tally.allResults.map((file) => file.filePath)).toEqual(['app-a/x.ts']);
        }
      } finally {
        record.mockRestore();
      }
    },
  );
});
