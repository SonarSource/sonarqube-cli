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

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { SqaaDelegatedBackend } from '@/commands/analyze/sqaa-delegated-backend.ts';
import type { PreparedSqaaRun } from '@/commands/analyze/sqaa-types.ts';
import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import { ServiceUnavailableError } from '@/core/server/errors.ts';
import { SonarHttpClient } from '@/core/server/http-client.ts';

import * as sqaaAnalyzerProcess from '../../../../src/commands/analyze/sqaa-analyzer-process.ts';
import { FakeConsole } from '../../../_common/fake-console.ts';

const PREPARED: PreparedSqaaRun = {
  connection: {
    auth: new ResolvedAuth({
      token: 't',
      serverUrl: 'https://sonarcloud.io',
      orgKey: 'org',
      connectionType: 'cloud',
      source: 'state',
    }),
    httpClient: new SonarHttpClient('https://sonarcloud.io', 't'),
  },
  files: {
    projects: [
      {
        projectKey: 'project',
        projectRoot: '/repo',
        files: [
          { absolutePath: '/repo/src/a.ts', displayPath: 'src/a.ts', serverPath: 'src/a.ts' },
        ],
      },
    ],
    displayProjects: [{ projectKey: 'project', paths: ['src/a.ts'] }],
    displayPaths: ['src/a.ts'],
  },
  mode: 'multi-file',
  ignored: [],
  displayBase: '/repo',
  displayDepth: 'DEEP',
};

const OPTIONS = { console: new FakeConsole(), silent: true };

describe('SqaaDelegatedBackend', () => {
  let analyzeSpy: ReturnType<typeof spyOn>;
  const underTest = new SqaaDelegatedBackend('/bin/cag', {
    organizationId: 'org-uuid',
    syncFileSources: false,
    sendSessionDiff: true,
  });

  beforeEach(() => {
    analyzeSpy = spyOn(sqaaAnalyzerProcess, 'runSqaaAnalyze');
  });

  afterEach(() => {
    analyzeSpy.mockRestore();
  });

  it('records the files as failed when the analyzer process times out', async () => {
    analyzeSpy.mockResolvedValue({
      ok: false,
      timedOut: true,
      failureMessage: 'sonar-context-augmentation timed out after 600000ms',
      stdout: '',
      stderr: '',
    });

    const tally = await underTest.run(PREPARED, OPTIONS);

    expect(tally.totalFailures).toBe(1);
    expect(tally.allResults[0]).toMatchObject({ filePath: 'src/a.ts' });
    expect((tally.allResults[0] as { failure: Error }).failure.message).toContain('timed out');
  });

  it.each([
    { name: 'invalid JSON', result: { ok: true, stdout: 'not json', stderr: '' } },
    {
      name: 'another contract version',
      result: { ok: true, stdout: JSON.stringify({ version: 2, files: [] }), stderr: '' },
    },
    {
      name: 'a failing exit code and no document',
      result: {
        ok: false,
        failureMessage: 'sonar-context-augmentation exited with code 3.',
        stdout: '',
        stderr: 'boom',
      },
    },
    {
      name: 'a spawn failure',
      result: {
        ok: false,
        failureMessage: 'sonar-context-augmentation failed to start: ENOENT',
        stdout: '',
        stderr: '',
      },
    },
  ])(
    'records the files as failed when the analyzer process answers with $name',
    async ({ result }) => {
      analyzeSpy.mockResolvedValue(result);

      const tally = await underTest.run(PREPARED, OPTIONS);

      expect(tally.totalFailures).toBe(1);
      expect(tally.globalError).toBeUndefined();
      const failure = (tally.allResults[0] as { failure: Error }).failure;
      expect(failure).toBeInstanceOf(CommandFailedError);
      expect(failure.message).toContain('The analyzer process gave no usable result.');
      expect((failure as CommandFailedError).remediationHint).toContain('sonar system status');
    },
  );

  describe('with several projects', () => {
    const SECOND_GROUP = {
      projectKey: 'other',
      projectRoot: '/other',
      files: [{ absolutePath: '/other/b.ts', displayPath: 'other/b.ts', serverPath: 'b.ts' }],
    };
    const TWO_PROJECTS: PreparedSqaaRun = {
      ...PREPARED,
      files: {
        ...PREPARED.files,
        projects: [...PREPARED.files.projects, SECOND_GROUP],
      },
    };
    const answerWith = (globalError: { code: string; message: string }) => ({
      ok: true as const,
      stdout: JSON.stringify({ version: 1, files: [], globalError }),
      stderr: '',
    });

    it('still analyzes the next project after an error the presenters do not render as run-level', async () => {
      analyzeSpy.mockResolvedValueOnce(answerWith({ code: 'unauthorized', message: 'Bad token' }));
      analyzeSpy.mockResolvedValueOnce({
        ok: true,
        stdout: JSON.stringify({
          version: 1,
          files: [{ path: 'b.ts', issues: [], errors: [], sessionDiff: 'none' }],
        }),
        stderr: '',
      });

      const tally = await underTest.run(TWO_PROJECTS, OPTIONS);

      expect(analyzeSpy).toHaveBeenCalledTimes(2);
      expect(tally.globalError).toBeUndefined();
      expect(tally.totalFailures).toBe(1);
      expect(tally.allResults).toHaveLength(2);
      expect(tally.allResults[0]).toMatchObject({ filePath: 'src/a.ts' });
      expect((tally.allResults[0] as { failure: Error }).failure.message).toContain('Bad token');
    });

    it("sends each project's own branch, and the run's branch to the others", async () => {
      analyzeSpy.mockResolvedValue({ ok: true, stdout: 'not json', stderr: '' });
      const projects = [PREPARED.files.projects[0], { ...SECOND_GROUP, branch: 'other-branch' }];

      await underTest.run(
        { ...TWO_PROJECTS, branch: 'main', files: { ...TWO_PROJECTS.files, projects } },
        OPTIONS,
      );

      const calls = analyzeSpy.mock.calls as Array<[{ request: string }]>;
      const branches = calls.map(
        ([{ request }]) => (JSON.parse(request) as { branchName?: string }).branchName,
      );
      expect(branches).toEqual(['main', 'other-branch']);
    });

    it('stops at a run-level error', async () => {
      analyzeSpy.mockResolvedValue(answerWith({ code: 'forbidden', message: 'Not entitled' }));

      const tally = await underTest.run(TWO_PROJECTS, OPTIONS);

      expect(analyzeSpy).toHaveBeenCalledTimes(1);
      expect(tally.globalError).toBeDefined();
    });
  });

  describe('session in the analyze request', () => {
    const backendWith = (sendSessionDiff: boolean) =>
      new SqaaDelegatedBackend('/bin/cag', {
        organizationId: 'org-uuid',
        syncFileSources: false,
        sendSessionDiff,
      });
    const requestSent = () =>
      JSON.parse((analyzeSpy.mock.calls[0][0] as { request: string }).request) as {
        session?: { id: string };
      };

    beforeEach(() => {
      analyzeSpy.mockResolvedValue({
        ok: true,
        stdout: JSON.stringify({
          version: 1,
          files: [{ path: 'src/a.ts', issues: [], errors: [], sessionDiff: 'none' }],
        }),
        stderr: '',
      });
    });

    it('sends the session id when the session diff is on', async () => {
      await backendWith(true).run(PREPARED, { ...OPTIONS, sessionId: 'session-1' });

      expect(requestSent().session).toEqual({ id: 'session-1' });
    });

    it('leaves the session out when the session diff is off', async () => {
      await backendWith(false).run(PREPARED, { ...OPTIONS, sessionId: 'session-1' });

      expect(requestSent().session).toBeUndefined();
    });

    it('leaves the session out when the caller has no session id', async () => {
      await backendWith(true).run(PREPARED, OPTIONS);

      expect(requestSent().session).toBeUndefined();
    });
  });

  it('reports a service_unavailable answer as the run-level unavailable error', async () => {
    analyzeSpy.mockResolvedValue({
      ok: true,
      stdout: JSON.stringify({
        version: 1,
        files: [],
        globalError: { code: 'service_unavailable', message: 'Analysis service at capacity' },
      }),
      stderr: '',
    });

    const tally = await underTest.run(PREPARED, OPTIONS);

    expect(tally.globalError?.cause).toBeInstanceOf(ServiceUnavailableError);
  });
});
