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

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { canonicalizePath } from '@/core/io/fs-utils.ts';
import type { LockRow } from '@/core/vortex/deep-analysis/db.ts';

import type { CliResult } from '../../harness';
import { TestHarness } from '../../harness';
import type {
  FakeSonarQubeServer,
  SqaaResponseConfig,
} from '../../harness/fake-sonarqube-server.ts';
import { parseSqaaRequestBody } from '../analyze/sqaa-request-helpers.ts';
import { commitFile, git, initGitRepo } from './git-test-helpers.ts';
import { registerDatabaseTests } from './stop-database-cases.ts';

const BLOCKING_STOP_PROTOCOL = {
  payloadFields: (cwd: unknown) => ({ cwd, hook_event_name: 'Stop' }),
  expectedContinuationOutput: {
    decision: 'block',
    reason: expect.stringContaining('Use Number.isNaN.'),
  },
};
const CLAUDE_CODEX_PROTOCOL = {
  ...BLOCKING_STOP_PROTOCOL,
  sessionIdField: 'session_id',
};
const AGENTS = {
  claude: { name: 'claude', ...CLAUDE_CODEX_PROTOCOL },
  codex: { name: 'codex', ...CLAUDE_CODEX_PROTOCOL },
  devin: {
    name: 'devin',
    ...CLAUDE_CODEX_PROTOCOL,
    payloadFields: () => ({
      hook_event_name: 'Stop',
      prompt_id: 'prompt',
      stop_hook_active: false,
    }),
  },
  opencode: {
    name: 'opencode',
    sessionIdField: 'sessionID',
    payloadFields: (cwd: unknown) => ({ cwd }),
    expectedContinuationOutput: {
      findings: expect.stringContaining('Use Number.isNaN.'),
    },
  },
  pi: {
    name: 'pi',
    sessionIdField: 'sessionID',
    payloadFields: (cwd: unknown) => ({ cwd, hasUI: true }),
    expectedContinuationOutput: {
      findings: expect.stringContaining('Use Number.isNaN.'),
    },
  },
  copilot: {
    name: 'copilot',
    ...BLOCKING_STOP_PROTOCOL,
    sessionIdField: 'sessionId',
  },
  cursor: {
    name: 'cursor',
    sessionIdField: 'conversation_id',
    payloadFields: (cwd: unknown) => ({
      workspace_roots: [cwd],
      generation_id: 'turn',
      hook_event_name: 'stop',
      status: 'completed',
      loop_count: 0,
    }),
    expectedContinuationOutput: {
      followup_message: expect.stringContaining('Use Number.isNaN.'),
    },
  },
} as const;
type Agent = (typeof AGENTS)[keyof typeof AGENTS];

const DATABASE_PATH = 'db/hooks/stop-hook-vortex-analysis.db';
const ISSUE = { rule: 'typescript:S2688', message: 'Use Number.isNaN.', startLine: 2 };
const BAD = 'export function invalid(value: number): boolean {\n  return value === NaN;\n}\n';
const GOOD =
  'export function invalid(value: number): boolean {\n  return Number.isNaN(value);\n}\n';

describe('agent stop hook', () => {
  let harness: TestHarness;
  let response: SqaaResponseConfig;
  let server: FakeSonarQubeServer;
  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=project\n');
    harness.cwd.writeFile('src/tracked.ts', BAD);
    git(['add', '.'], harness.cwd.path);
    git(['commit', '-m', 'baseline'], harness.cwd.path);
    response = { issues: [{ ...ISSUE }] };
    server = await harness
      .newFakeServer()
      .withAuthToken('test-token')
      .withSqaaResponse(response)
      .start();
    harness.withAuth(server.baseUrl(), 'test-token', 'org');
  });
  afterEach(async () => {
    await harness.dispose();
  });
  function payloadFor(agent: Agent, extra: Record<string, unknown> = {}) {
    const { sessionId = 'session', cwd = harness.cwd.path, ...rest } = extra;
    return {
      [agent.sessionIdField]: sessionId,
      ...agent.payloadFields(cwd),
      ...rest,
    };
  }
  function invokeAgent(agent: Agent, extra = {}) {
    return harness.runWithStdin(
      `hook agent-stop --agent ${agent.name}`,
      JSON.stringify(payloadFor(agent, extra)),
      { extraEnv: agent.name === 'devin' ? { DEVIN_PROJECT_DIR: harness.cwd.path } : {} },
    );
  }
  function expectAgentContinuation(agent: Agent, result: CliResult) {
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject(agent.expectedContinuationOutput);
  }
  async function cursorEdit(file: string, extra: Record<string, unknown> = {}) {
    const result = await harness.runWithStdin(
      'hook cursor-after-file-edit',
      JSON.stringify(
        payloadFor(AGENTS.cursor, { hook_event_name: 'afterFileEdit', file_path: file, ...extra }),
      ),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
  }
  function analyses() {
    return server
      .getRecordedRequests()
      .filter(({ path }) => path === '/api/v2/a3s/analyses' || path === '/a3s-analysis/analyses');
  }
  function withDb<T>(operation: (db: Database) => T): T {
    const db = new Database(harness.cliHome.file(DATABASE_PATH).path, {
      strict: true,
    });
    try {
      return operation(db);
    } finally {
      db.close(true);
    }
  }
  function readState(agent: string, sessionId = 'session') {
    return withDb((db) => {
      const row = db
        .query<{ count: number | null; locks: number; successful: number }, [string, string]>(
          `
        SELECT
          (SELECT analysis_count FROM vortex_analysis_counters
            WHERE agent = ? AND session_id = ?) AS count,
          (SELECT count(*) FROM vortex_analysis_locks) AS locks,
          (SELECT count(*) FROM vortex_successful_analyses) AS successful
      `,
        )
        .get(agent, sessionId);
      return { count: row?.count ?? undefined, locks: row?.locks, successful: row?.successful };
    });
  }

  function expectSilentStop(result: CliResult): void {
    expect(result.exitCode).toBe(0);
    const output = result.stdout.trim();
    expect(output ? JSON.parse(output) : {}).toEqual(
      output ? { systemMessage: expect.any(String) } : {},
    );
  }

  it.each([
    [AGENTS.claude, true],
    [AGENTS.codex, false],
  ] as const)(
    'reports a project recorded against another server only through a system message: %o',
    async (agent, told) => {
      harness.cwd.writeFile(
        '.sonar-config.json',
        JSON.stringify({
          project: { path: '.', serverUrl: 'https://sonar.other.example', projectKey: 'project' },
        }),
      );

      const result = await invokeAgent(agent);

      expect(result.exitCode).toBe(0);
      if (told) {
        expect(JSON.parse(result.stdout)).toEqual({
          systemMessage: expect.stringContaining('this project uses https://sonar.other.example'),
        });
      } else {
        expect(result.stdout.trim()).toBe('');
      }
      expect(analyses()).toHaveLength(0);
    },
    { timeout: 30000 },
  );

  describe('shared handler', () => {
    const agent = 'claude';
    const otherAgent = 'codex';
    const command = 'hook agent-stop --agent claude';
    function payload(extra: Record<string, unknown> = {}) {
      return payloadFor(AGENTS.claude, extra);
    }
    function invoke(extra = {}) {
      return invokeAgent(AGENTS.claude, extra);
    }
    function expectContinuation(result: CliResult) {
      expectAgentContinuation(AGENTS.claude, result);
    }
    function queryState(sessionId = 'session') {
      return readState(agent, sessionId);
    }

    function readSessionCounters() {
      return withDb((db) =>
        Object.fromEntries<number>(
          db
            .query<{ session_id: string; analysis_count: number }, [string]>(
              'SELECT session_id, analysis_count FROM vortex_analysis_counters WHERE agent = ?',
            )
            .all(agent)
            .map(({ session_id, analysis_count }) => [session_id, analysis_count]),
        ),
      );
    }

    async function whileAnalysisRuns(operation: () => void | Promise<void>) {
      const received = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      response.beforeSqaaResponse = async () => {
        received.resolve();
        await release.promise;
      };
      const running = invoke();
      try {
        await Promise.race([
          received.promise,
          running.then(() => {
            throw new Error('Analysis did not start');
          }),
        ]);
        response.beforeSqaaResponse = undefined;
        await operation();
      } finally {
        release.resolve();
        await running;
      }
      return running;
    }

    function readLocks() {
      return withDb((db) =>
        db.query<LockRow, []>('SELECT * FROM vortex_analysis_locks ORDER BY fingerprint').all(),
      );
    }

    registerDatabaseTests({
      get harness() {
        return harness;
      },
      invoke,
      expectSilentStop,
      expectContinuation,
      analyses,
      queryState,
      withDb,
      BAD,
      GOOD,
      ISSUE,
      DATABASE_PATH,
      readLocks,
      whileAnalysisRuns,
      get response() {
        return response;
      },
    });

    describe('session counters and cached analyses', () => {
      it('treats SQL in session IDs as data and keeps agent counters separate', async () => {
        const sessionId = "session'); DROP TABLE vortex_analysis_locks; --";
        await invoke({ sessionId });
        withDb((db) =>
          db.run('INSERT INTO vortex_analysis_counters VALUES (?, ?, ?, ?)', [
            otherAgent,
            sessionId,
            2,
            Math.floor(Date.now() / 1000),
          ]),
        );
        harness.cwd.writeFile('src/new.ts', BAD);
        expectContinuation(await invoke({ sessionId }));
        expect(
          withDb((db) =>
            db
              .query('SELECT agent, analysis_count FROM vortex_analysis_counters ORDER BY agent')
              .all(),
          ),
        ).toEqual(
          [
            { agent, analysis_count: 1 },
            { agent: otherAgent, analysis_count: 2 },
          ].sort((a, b) => a.agent.localeCompare(b.agent)),
        );
        await invoke({ sessionId });
        expect(
          withDb((db) =>
            db
              .query('SELECT agent, analysis_count FROM vortex_analysis_counters ORDER BY agent')
              .all(),
          ),
        ).toEqual(
          [
            { agent, analysis_count: 0 },
            { agent: otherAgent, analysis_count: 2 },
          ].sort((a, b) => a.agent.localeCompare(b.agent)),
        );
      }, 30000);

      it('reanalyzes expired results and removes stale state while preserving recent and running sessions', async () => {
        harness.cwd.writeFile('src/new.ts', BAD);
        expectContinuation(await invoke());
        const now = Math.floor(Date.now() / 1000);
        withDb((db) => {
          db.run('UPDATE vortex_successful_analyses SET analyzed_at = 1');
          db.run('UPDATE vortex_analysis_counters SET updated_at = 1');
          for (const [session, expires] of [
            ['expired', 1],
            ['live', now + 3600],
          ] as const) {
            db.run('INSERT INTO vortex_analysis_counters VALUES (?, ?, ?, ?)', [
              agent,
              session,
              2,
              1,
            ]);
            db.run('INSERT INTO vortex_analysis_locks VALUES (?, ?, ?, ?, ?, NULL)', [
              session,
              session,
              expires,
              agent,
              session,
            ]);
          }
          db.run('INSERT INTO vortex_analysis_counters VALUES (?, ?, ?, ?)', [
            agent,
            'fresh',
            2,
            now,
          ]);
          db.run('INSERT INTO vortex_analysis_counters VALUES (?, ?, ?, ?)', [
            agent,
            'abandoned',
            3,
            1,
          ]);
          db.run('INSERT INTO vortex_successful_analyses VALUES (?, ?)', ['fresh', now]);
        });
        expectContinuation(await invoke());
        expect(analyses()).toHaveLength(2);
        expect(readSessionCounters()).toEqual({ session: 1, live: 2, fresh: 2 });
        expect(queryState()).toEqual({ count: 1, locks: 1, successful: 2 });
        expect(readLocks().map(({ fingerprint }) => fingerprint)).toEqual(['live']);
        expect(
          withDb((db) => db.query('SELECT fingerprint FROM vortex_successful_analyses').all()),
        ).toContainEqual({ fingerprint: 'fresh' });
      }, 30000);

      it('retries unchanged files after analysis fails', async () => {
        harness.cwd.writeFile('src/new.ts', BAD);
        response.errors = [{ code: 'failure', message: 'Analysis incomplete' }];
        expectSilentStop(await invoke());
        expect(queryState()).toEqual({ count: 0, locks: 0, successful: 0 });
        response.errors = [];
        const retried = await invoke();
        expectContinuation(retried);
        expect(analyses()).toHaveLength(2);
        expect(queryState()).toEqual({ count: 1, locks: 0, successful: 1 });
      }, 30000);

      it('reuses a successful analysis across sessions without emitting findings again', async () => {
        harness.cwd.writeFile('src/new.ts', BAD);
        expectContinuation(await invoke());
        const other = await invoke({ sessionId: 'other' });
        expectSilentStop(other);
        expect(analyses()).toHaveLength(1);
        expect(queryState()).toEqual({ count: 1, locks: 0, successful: 1 });
        expect(readSessionCounters().other).toBeUndefined();
      }, 30000);

      it('keeps session counters and resets separate', async () => {
        harness.cwd.writeFile('src/new.ts', BAD);
        await invoke();
        harness.cwd.writeFile('src/new.ts', BAD + '// another change\n');
        await invoke({ sessionId: 'other' });
        expect(readSessionCounters()).toEqual({ session: 1, other: 1 });
        await invoke({ sessionId: 'other' });
        expect(readSessionCounters()).toEqual({ session: 1, other: 0 });
        harness.cwd.writeFile('src/new.ts', BAD + '// third change\n');
        expectContinuation(await invoke());
        expect(readSessionCounters()).toEqual({ session: 2, other: 0 });
        expect(analyses()).toHaveLength(3);
      }, 30000);

      it('asks for fixes until analysis is clean', async () => {
        harness.cwd.writeFile('src/tracked.ts', BAD + '\n');
        const first = await invoke();
        expectContinuation(first);
        expect(queryState()).toEqual({ count: 1, locks: 0, successful: 1 });
        expect(parseSqaaRequestBody(analyses()[0].body).analysisDepth).toBe('DEEP');
        harness.cwd.writeFile('src/tracked.ts', GOOD);
        response.issues = [];
        const second = await invoke({ stop_hook_active: true });
        expectSilentStop(second);
        expect(analyses()).toHaveLength(2);
        expect(queryState()).toEqual({ count: 0, locks: 0, successful: 2 });
        expectSilentStop(await invoke());
        expect(analyses()).toHaveLength(2);
      }, 30000);

      it('requests three fix continuations and stops on the fourth completion without analysis', async () => {
        for (let attempt = 1; attempt <= 3; attempt++) {
          harness.cwd.writeFile('src/new.ts', BAD + `// attempt ${attempt}\n`);
          const result = await invoke({ stop_hook_active: attempt > 1 });
          expectContinuation(result);
          expect(queryState()).toEqual({ count: attempt, locks: 0, successful: attempt });
        }
        harness.cwd.writeFile('src/new.ts', BAD + '// fourth completion\n');
        expectSilentStop(await invoke({ stop_hook_active: true }));
        expect(analyses()).toHaveLength(3);
        expect(queryState()).toEqual({ count: 0, locks: 0, successful: 3 });

        expectContinuation(await invoke());
        expect(analyses()).toHaveLength(4);
        expect(queryState()).toEqual({ count: 1, locks: 0, successful: 4 });
      }, 45000);
    });

    describe('locks and concurrent analyses', () => {
      it.each([
        ['missing', null],
        ['zero', 0],
      ] as const)(
        'skips analysis and preserves running locks when the session counter is %s',
        async (_description, count) => {
          await invoke();
          withDb((db) => {
            if (count === null) db.run('DELETE FROM vortex_analysis_counters');
            else
              db.run('INSERT INTO vortex_analysis_counters VALUES (?, ?, 0, ?)', [
                agent,
                'session',
                Math.floor(Date.now() / 1000),
              ]);
            db.run('INSERT INTO vortex_analysis_locks VALUES (?, ?, ?, ?, ?, NULL)', [
              'in-flight',
              'owner',
              Math.floor(Date.now() / 1000) + 3600,
              agent,
              'session',
            ]);
          });
          const locks = readLocks();
          harness.cwd.writeFile('src/new.ts', BAD);
          const result = await invoke();
          expectSilentStop(result);
          expect(analyses()).toHaveLength(0);
          expect(queryState()).toEqual({ count: count ?? undefined, locks: 1, successful: 0 });
          expect(readLocks()).toEqual(locks);
        },
        30000,
      );

      it.each([
        ['its lock was deleted', 'DELETE FROM vortex_analysis_locks', false],
        [
          'its lock token changed',
          "UPDATE vortex_analysis_locks SET lock_token = 'replacement'",
          false,
        ],
        [
          'its lock belongs to another agent',
          `UPDATE vortex_analysis_locks SET agent = '${otherAgent}'`,
          false,
        ],
        [
          'its lock belongs to another session',
          "UPDATE vortex_analysis_locks SET session_id = 'replacement'",
          false,
        ],
        ['its lock expired', 'UPDATE vortex_analysis_locks SET lock_expires_at = 1', true],
        ['its session counter was deleted', 'DELETE FROM vortex_analysis_counters', false],
        [
          'its session counter was reset to zero',
          'UPDATE vortex_analysis_counters SET analysis_count = 0',
          false,
        ],
      ] as const)(
        'discards the analysis result when %s',
        async (_description, sql, expires) => {
          harness.cwd.writeFile('src/new.ts', BAD);
          let locks: ReturnType<typeof readLocks> = [];
          const result = await whileAnalysisRuns(() => {
            withDb((db) => db.run(sql));
            locks = readLocks();
          });
          expectSilentStop(result);
          expect(analyses()).toHaveLength(1);
          expect(
            withDb((db) => db.query('SELECT fingerprint FROM vortex_successful_analyses').all()),
          ).toEqual([]);
          expect(readLocks()).toEqual(expires ? [] : locks);
        },
        20000,
      );

      it.each([
        ['finds issues', 'continue'],
        ['finds no issues', 'stop'],
        ['fails', 'failed'],
      ] as const)(
        'keeps the shared attempt count while another analysis runs, even when this analysis %s',
        async (_description, outcome) => {
          harness.cwd.writeFile('src/new.ts', BAD);
          if (outcome === 'stop') response.issues = [];
          if (outcome === 'failed') response.errors = [{ code: 'failure', message: 'Incomplete' }];
          const result = await whileAnalysisRuns(() => {
            const [lock] = readLocks();
            expect(lock).toMatchObject({ agent, session_id: 'session' });
            expect(lock.lock_token).toBeString();
            const remaining = lock.lock_expires_at - Math.floor(Date.now() / 1000);
            expect(remaining).toBeGreaterThan(60);
            expect(remaining).toBeLessThanOrEqual(120);
            withDb((db) => {
              db.run('INSERT INTO vortex_analysis_locks VALUES (?, ?, ?, ?, ?, NULL)', [
                'another-fingerprint',
                'another-token',
                Math.floor(Date.now() / 1000) + 3600,
                agent,
                'session',
              ]);
              db.run('UPDATE vortex_analysis_counters SET analysis_count = 2');
            });
          });
          expect(result.exitCode).toBe(0);
          if (outcome === 'continue') expectContinuation(result);
          else expectSilentStop(result);
          expect(queryState()).toEqual({
            count: 2,
            locks: 1,
            successful: outcome === 'failed' ? 0 : 1,
          });
          expect(readLocks()[0].fingerprint).toBe('another-fingerprint');
        },
        20000,
      );

      it('analyzes different file changes concurrently using separate locks and a shared attempt count', async () => {
        harness.cwd.writeFile('src/new.ts', BAD);
        await whileAnalysisRuns(async () => {
          const [first] = readLocks();
          harness.cwd.writeFile('src/new.ts', BAD + '// changed\n');
          response.beforeSqaaResponse = () => {
            const locks = readLocks();
            expect(locks).toHaveLength(2);
            expect(new Set(locks.map(({ lock_token }) => lock_token)).size).toBe(2);
            expect(readSessionCounters().session).toBe(2);
            return Promise.resolve();
          };
          const second = await invoke();
          expectContinuation(second);
          expect(queryState()).toEqual({ count: 2, locks: 1, successful: 1 });
          expect(readLocks()).toEqual([first]);
          harness.cwd.writeFile('src/new.ts', BAD);
        });
        expect(queryState()).toEqual({ count: 2, locks: 0, successful: 2 });
      }, 30000);

      it('discards results when files change during analysis', async () => {
        harness.cwd.writeFile('src/new.ts', BAD);
        const result = await whileAnalysisRuns(() => {
          harness.cwd.writeFile('src/new.ts', GOOD);
        });
        expectSilentStop(result);
        expect(analyses()).toHaveLength(1);
        expect(queryState()).toEqual({ count: 0, locks: 0, successful: 0 });
      }, 15000);

      it('runs only one analysis for simultaneous stops on the same files', async () => {
        harness.cwd.writeFile('src/new.ts', BAD);
        const first = await whileAnalysisRuns(async () => {
          const second = await invoke();
          expectSilentStop(second);
          expect(analyses()).toHaveLength(1);
          expect(queryState()).toEqual({ count: 1, locks: 1, successful: 0 });
        });
        expectContinuation(first);
        expect(queryState()).toEqual({ count: 1, locks: 0, successful: 1 });
      }, 30000);

      it('replaces an expired lock and rejects its late result', async () => {
        harness.cwd.writeFile('src/new.ts', BAD);
        const savedAt = Math.floor(Date.now() / 1000) + 3600;
        const first = await whileAnalysisRuns(async () => {
          withDb((db) => db.run('UPDATE vortex_analysis_locks SET lock_expires_at = 1'));
          const replacement = await invoke({ sessionId: 'other' });
          expectContinuation(replacement);
          expect(queryState('other')).toEqual({ count: 1, locks: 0, successful: 1 });
          withDb((db) =>
            db.run('UPDATE vortex_successful_analyses SET analyzed_at = ?', [savedAt]),
          );
        });
        expectSilentStop(first);
        expect(analyses()).toHaveLength(2);
        expect(queryState('other')).toEqual({ count: 1, locks: 0, successful: 1 });
        expect(
          withDb(
            (db) =>
              db
                .query<{ analyzed_at: number }, []>(
                  'SELECT analyzed_at FROM vortex_successful_analyses',
                )
                .get()?.analyzed_at,
          ),
        ).toBe(savedAt);
      }, 30000);
    });

    describe('payloads and skipped analysis', () => {
      it('uses the agent working directory for Git and project discovery', async () => {
        harness.cwd.writeFile('src/new.ts', BAD);
        const result = await harness.runWithStdin(command, JSON.stringify(payload()), {
          cwd: harness.userHome.path,
        });
        expectContinuation(result);
        expect(analyses()).toHaveLength(1);
      }, 15000);

      it('allows stopping without a connection', async () => {
        harness.cwd.writeFile('src/new.ts', BAD);
        expectContinuation(await invoke());
        expect(queryState().count).toBe(1);
        harness.state().clearAuth();
        const result = await invoke();
        expectSilentStop(result);
        expect(analyses()).toHaveLength(1);
        expect(queryState()).toEqual({ count: 0, locks: 0, successful: 1 });
      }, 15000);

      it('allows stopping outside a Git repository', async () => {
        harness.cwd.writeFile('src/new.ts', BAD);
        expectContinuation(await invoke());
        expect(queryState().count).toBe(1);
        const result = await harness.runWithStdin(
          command,
          JSON.stringify(payload({ cwd: harness.userHome.path })),
        );
        expectSilentStop(result);
        expect(analyses()).toHaveLength(1);
        expect(queryState()).toEqual({ count: 0, locks: 0, successful: 1 });
      }, 15000);

      it('allows stopping for an unknown agent', async () => {
        const result = await harness.runWithStdin('hook agent-stop --agent unknown', '{}');
        expectSilentStop(result);
        expect(analyses()).toHaveLength(0);
      }, 15000);

      it.each([403, 500])(
        'silently allows stopping when analysis returns HTTP %i',
        async (status) => {
          server = await harness
            .newFakeServer()
            .withAuthToken('test-token')
            .withSqaaStatusCode(status, 'Analysis unavailable')
            .start();
          harness.withAuth(server.baseUrl(), 'test-token', 'org');
          harness.cwd.writeFile('src/new.ts', BAD);
          const result = await invoke();
          expectSilentStop(result);
          expect(analyses()).toHaveLength(1);
          expect(queryState()).toEqual({ count: 0, locks: 0, successful: 0 });
        },
        15000,
      );

      it('allows stopping when no project is configured', async () => {
        git(['rm', 'sonar-project.properties'], harness.cwd.path);
        harness.cwd.writeFile('src/new.ts', BAD);
        const result = await invoke();
        expectSilentStop(result);
        expect(analyses()).toHaveLength(0);
      }, 15000);

      it.each([undefined, 42, '   '])(
        'allows stopping with an invalid session ID: %j',
        async (sessionId) => {
          harness.cwd.writeFile('src/new.ts', BAD);
          expectSilentStop(
            await harness.runWithStdin(
              command,
              JSON.stringify({
                session_id: sessionId,
                ...CLAUDE_CODEX_PROTOCOL.payloadFields(harness.cwd.path),
              }),
            ),
          );
          expect(analyses()).toHaveLength(0);
          expect(harness.cliHome.exists('db', 'hooks', 'stop-hook-vortex-analysis.db')).toBe(false);
        },
        15000,
      );

      it.each([null, {}])(
        'allows stopping with an invalid adapter payload: %j',
        async (payload) => {
          harness.cwd.writeFile('src/new.ts', BAD);
          expectSilentStop(await harness.runWithStdin(command, JSON.stringify(payload)));
          expect(analyses()).toHaveLength(0);
        },
        15000,
      );

      it.each([42, '   '])(
        'allows stopping with an invalid working directory: %j',
        async (cwd) => {
          harness.cwd.writeFile('src/new.ts', BAD);
          expectSilentStop(await invoke({ cwd }));
          expect(analyses()).toHaveLength(0);
        },
        15000,
      );

      it('allows stopping with malformed JSON', async () => {
        const result = await harness.runWithStdin(command, 'not json');
        expectSilentStop(result);
        expect(analyses()).toHaveLength(0);
      }, 15000);
    });
  });

  it.each(Object.values(AGENTS))(
    '$name emits findings for its session and stops silently after the files are fixed',
    async (agent) => {
      harness.cwd.writeFile('src/new.ts', BAD);
      if (agent.name === 'cursor') await cursorEdit(harness.cwd.file('src/new.ts').path);
      const result = await invokeAgent(agent);
      expectAgentContinuation(agent, result);
      expect(readState(agent.name)).toEqual({ count: 1, locks: 0, successful: 1 });
      expect(parseSqaaRequestBody(analyses()[0].body).analysisDepth).toBe('DEEP');
      harness.cwd.writeFile('src/new.ts', GOOD);
      if (agent.name === 'cursor') await cursorEdit(harness.cwd.file('src/new.ts').path);
      response.issues = [];
      expectSilentStop(await invokeAgent(agent));
      expect(analyses()).toHaveLength(2);
      expect(readState(agent.name)).toEqual({ count: 0, locks: 0, successful: 2 });
    },
    30000,
  );

  describe('Cursor', () => {
    it.each(['aborted', 'error', undefined])(
      'skips analysis for Cursor status %j',
      async (status) => {
        harness.cwd.writeFile('src/new.ts', BAD);
        await cursorEdit(harness.cwd.file('src/new.ts').path);
        expectSilentStop(await invokeAgent(AGENTS.cursor, { status }));
        expectSilentStop(await invokeAgent(AGENTS.cursor));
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
        harness.cwd.writeFile('src/new.ts', BAD);
        await cursorEdit(harness.cwd.file('src/new.ts').path);
        expectSilentStop(await invokeAgent(AGENTS.cursor, { workspace_roots: workspaceRoots }));
        expect(analyses()).toHaveLength(0);
      },
      15000,
    );

    it('normalizes Cursor drive paths and accepts edits under the second root', async () => {
      harness.cwd.writeFile('src/new.ts', BAD);
      const root = process.platform === 'win32' ? '/' + harness.cwd.path : harness.cwd.path;
      await cursorEdit(root + '/src/new.ts');
      const result = await invokeAgent(AGENTS.cursor, {
        workspace_roots: [harness.userHome.path, root],
      });
      expectAgentContinuation(AGENTS.cursor, result);
      expect(analyses()).toHaveLength(1);
    }, 30_000);

    const invokeCursor = (extra = {}) => invokeAgent(AGENTS.cursor, extra);

    async function editBothWorktrees() {
      const linked = join(dirname(harness.cwd.path), 'second tree');
      git(['worktree', 'add', '-b', 'topic-b', linked], harness.cwd.path);
      for (const root of [harness.cwd.path, linked]) {
        const path = join(root, 'src/new.ts');
        writeFileSync(path, BAD);
        await cursorEdit(path);
      }
      return linked;
    }

    it('makes no analysis request on a read-only turn in a dirty checkout', async () => {
      harness.cwd.writeFile('src/tracked.ts', GOOD);
      harness.cwd.writeFile('src/unrelated.ts', BAD);
      expectSilentStop(await invokeCursor());
      expect(analyses()).toHaveLength(0);
    }, 30_000);

    it('analyzes only the edited file in the linked worktree, even after a commit', async () => {
      const linked = join(dirname(harness.cwd.path), 'linked');
      git(['worktree', 'add', '-b', 'topic-b', linked], harness.cwd.path);
      harness.cwd.writeFile('src/unrelated.ts', BAD);
      writeFileSync(join(linked, 'sonar-project.properties'), 'sonar.projectKey=linked\n');
      const file = join(linked, 'src/new.ts');
      writeFileSync(file, GOOD);
      await cursorEdit(file);
      git(['add', 'src/new.ts'], linked);
      git(['commit', '-m', 'turn'], linked);
      response.issues = [];
      expectSilentStop(await invokeCursor());
      expect(analyses()).toHaveLength(1);
      expect(parseSqaaRequestBody(analyses()[0].body).files).toHaveLength(1);
      expect(analyses().map(({ body }) => parseSqaaRequestBody(body))).toMatchObject([
        {
          branchName: 'topic-b',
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
      expect(message).toContain(canonicalizePath(harness.cwd.path));
      expect(message).toContain(canonicalizePath(linked));
      expect(message).toContain('topic-b');
      expect(message.match(/Use Number.isNaN/g)).toHaveLength(2);
      expect(analyses()).toHaveLength(2);
      expect(readState('cursor')).toEqual({ count: 1, locks: 0, successful: 1 });
    }, 30_000);

    it('suppresses the entire follow-up when the second worktree analysis fails', async () => {
      await editBothWorktrees();
      let requests = 0;
      response.beforeSqaaResponse = () => {
        if (++requests === 2) {
          response.errors = [{ code: 'INTERNAL_ERROR', message: 'Failed' }];
        }
        return Promise.resolve();
      };
      expectSilentStop(await invokeCursor());
      expect(analyses()).toHaveLength(2);
      expect(readState('cursor')).toEqual({ count: 0, locks: 0, successful: 0 });
    }, 30_000);

    it('does not report or cache partial findings when a second repo has no project', async () => {
      const { cwd } = harness;
      const other = join(dirname(cwd.path), 'unconfigured');
      initGitRepo(other);
      commitFile(other, 'new.ts', BAD);
      await cursorEdit(cwd.file('src/tracked.ts').path);
      await cursorEdit(join(other, 'new.ts'));
      expectSilentStop(await invokeCursor({ workspace_roots: [cwd.path, other] }));
      expect(analyses()).toHaveLength(1);
      expect(readState('cursor')).toEqual({ count: 0, locks: 0, successful: 0 });
    }, 30_000);

    it('skips an incompletely mapped worktree before submitting any files', async () => {
      const { cwd } = harness;
      const project = {
        serverUrl: server.baseUrl(),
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
      expect(readState('cursor')).toEqual({ count: 0, locks: 0, successful: 0 });
    }, 30_000);

    it('isolates concurrent conversations and generations and never replays an edit', async () => {
      const { cwd } = harness;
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
      expectAgentContinuation(AGENTS.cursor, first);
      expectAgentContinuation(AGENTS.cursor, other);
      expect(JSON.parse(first.stdout).followup_message).toContain('src/new.ts');
      expect(JSON.parse(other.stdout).followup_message).toContain('src/unrelated.ts');
      expectSilentStop(await invokeCursor());
      expectAgentContinuation(AGENTS.cursor, await invokeCursor({ generation_id: 'next' }));
      const requests = analyses().map(({ body }) => parseSqaaRequestBody(body).files);
      expect(requests.map((files) => files?.length)).toEqual([1, 1, 1]);
      const paths = requests.slice(0, 2).map((files) => files?.[0].path);
      expect(paths).toContain('src/new.ts');
      expect(paths).toContain('src/unrelated.ts');
      expect(requests[2]).toMatchObject([{ path: 'src/tracked.ts', content: GOOD }]);
    }, 30_000);

    it('keeps a re-edit during analysis for the next stop and suppresses stale feedback', async () => {
      const { cwd } = harness;
      const file = cwd.file('src/tracked.ts').path;
      await cursorEdit(file);
      response.beforeSqaaResponse = async () => {
        cwd.writeFile('src/tracked.ts', BAD + '// new edit');
        await cursorEdit(file);
      };
      expectSilentStop(await invokeCursor());
      response.beforeSqaaResponse = undefined;
      expectAgentContinuation(AGENTS.cursor, await invokeCursor());
      expect(analyses()).toHaveLength(2);
    }, 30_000);

    it('expires abandoned edits and skips malformed or unavailable state', async () => {
      harness.cwd.writeFile('src/new.ts', BAD);
      const file = harness.cwd.file('src/new.ts').path;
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

  describe('Pi', () => {
    it.each([false, undefined])(
      'skips Pi sessions without an explicit UI flag: %j',
      async (hasUI) => {
        harness.cwd.writeFile('src/new.ts', BAD);
        expectSilentStop(await invokeAgent(AGENTS.pi, { hasUI }));
        expect(analyses()).toHaveLength(0);
      },
      15000,
    );
  });

  describe('Devin', () => {
    it('uses DEVIN_PROJECT_DIR for Git and project discovery', async () => {
      harness.cwd.writeFile('src/new.ts', BAD);
      const result = await harness.runWithStdin(
        'hook agent-stop --agent devin',
        JSON.stringify({ session_id: 'session', cwd: harness.userHome.path }),
        {
          cwd: harness.userHome.path,
          extraEnv: { DEVIN_PROJECT_DIR: harness.cwd.path },
        },
      );
      expectAgentContinuation(AGENTS.devin, result);
      expect(analyses()).toHaveLength(1);
    }, 15000);

    it.each(['missing-project-directory', '   '])(
      'allows stopping with an invalid DEVIN_PROJECT_DIR: %j',
      async (cwd) => {
        harness.cwd.writeFile('src/new.ts', BAD);
        const result = await harness.runWithStdin(
          'hook agent-stop --agent devin',
          JSON.stringify({ session_id: 'session', cwd: harness.cwd.path }),
          { extraEnv: { DEVIN_PROJECT_DIR: cwd } },
        );
        expectSilentStop(result);
        expect(analyses()).toHaveLength(0);
      },
      15000,
    );
  });
});
