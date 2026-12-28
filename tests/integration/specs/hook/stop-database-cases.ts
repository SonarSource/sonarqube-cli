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

import { readdirSync } from 'node:fs';

import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';

import type { LockRow } from '@/core/vortex/deep-analysis/db.ts';

import type { CliResult, TestHarness } from '../../harness';
import type { SqaaResponseConfig } from '../../harness/fake-sonarqube-server.ts';

interface DatabaseTestContext {
  harness: TestHarness;
  response: SqaaResponseConfig;
  BAD: string;
  GOOD: string;
  ISSUE: { rule: string; message: string; startLine: number };
  DATABASE_PATH: string;
  readLocks: () => LockRow[];
  whileAnalysisRuns: (operation: () => void | Promise<void>) => Promise<CliResult>;
  invoke: (extra?: Record<string, unknown>) => Promise<CliResult>;
  expectSilentStop: (result: CliResult) => void;
  expectContinuation: (result: CliResult) => void;
  analyses: () => unknown[];
  queryState: (session?: string) => {
    count: number | undefined;
    locks: number | undefined;
    successful: number | undefined;
  };
  withDb: <T>(operation: (db: Database) => T) => T;
}

export function registerDatabaseTests(context: DatabaseTestContext): void {
  const {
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
  } = context;
  const agent = 'claude';
  function databaseFiles() {
    return readdirSync(context.harness.cliHome.file('db/hooks').path);
  }
  describe('database setup and recovery', () => {
    it('records one path per Cursor edit without retaining the edit payload', async () => {
      const path = context.harness.cwd.file('src/tracked.ts').path;
      const event = JSON.stringify({
        conversation_id: 'chat',
        generation_id: 'turn',
        file_path: path,
        edits: [{ old_string: BAD, new_string: GOOD }],
      });
      for (const input of [event, event, 'malformed']) {
        const result = await context.harness.runWithStdin('hook cursor-after-file-edit', input);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe('');
      }
      expect(analyses()).toHaveLength(0);
      expect(withDb((db) => db.query('SELECT * FROM vortex_turn_edits').all())).toEqual([
        {
          agent: 'cursor',
          session_id: 'chat',
          generation_id: 'turn',
          path,
          updated_at: expect.any(Number),
          revision: 2,
        },
      ]);
    }, 15000);

    it('upgrades version 2 without dropping existing baselines', async () => {
      await invoke();
      withDb((db) => {
        db.run('DROP TABLE vortex_turn_edits');
        db.run('PRAGMA user_version = 2');
        db.run('INSERT INTO vortex_turn_baselines VALUES (?, ?, ?, ?)', [
          'claude',
          'other',
          'a'.repeat(40),
          Math.floor(Date.now() / 1000),
        ]);
      });
      expectSilentStop(await invoke());
      withDb((db) => {
        expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 3 });
        expect(db.query('SELECT session_id FROM vortex_turn_baselines').all()).toEqual([
          { session_id: 'other' },
        ]);
        expect(db.query('SELECT * FROM vortex_turn_edits').all()).toEqual([]);
      });
    }, 15000);

    it('creates the analysis tables once and reuses them on later hook calls', async () => {
      expectSilentStop(await invoke());
      expect(analyses()).toHaveLength(0);
      expect(queryState()).toEqual({ count: undefined, locks: 0, successful: 0 });
      const metadata = () =>
        withDb((db) => ({
          version: db.query('PRAGMA user_version').get(),
          journal: db.query('PRAGMA journal_mode').get(),
          tables: db
            .query("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .all(),
        }));
      const created = metadata();
      expect(created.version).toEqual({ user_version: 3 });
      expect(created.journal).toEqual({ journal_mode: 'wal' });
      expect(created.tables).toHaveLength(5);
      context.harness.cwd.writeFile('src/new.ts', BAD);
      expectContinuation(await invoke());
      expect(metadata()).toEqual(created);
      expect(queryState()).toEqual({ count: 1, locks: 0, successful: 1 });
    }, 30000);

    it('prevents invalid counts, timestamps, and empty identifiers from being stored', async () => {
      await invoke();
      withDb((db) => {
        for (const count of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
          expect(() =>
            db.run('INSERT INTO vortex_analysis_counters VALUES (?, ?, ?, ?)', [
              agent,
              'invalid',
              count,
              1,
            ]),
          ).toThrow();
        }
        for (const agent of ['', null]) {
          expect(() =>
            db.run('INSERT INTO vortex_analysis_counters VALUES (?, ?, ?, ?)', [
              agent,
              'invalid',
              1,
              1,
            ]),
          ).toThrow();
        }
        expect(() =>
          db.run('INSERT INTO vortex_analysis_counters VALUES (?, ?, ?, ?)', [
            agent,
            'invalid',
            1,
            -1,
          ]),
        ).toThrow();
        for (const row of [
          ['', 'invalid', 'a'.repeat(40), 1],
          [agent, '', 'a'.repeat(40), 1],
          [agent, 'invalid', '', 1],
          [agent, 'invalid', null, 1],
          [agent, 'invalid', 'a'.repeat(40), -1],
          [agent, 'invalid', 'a'.repeat(40), 1.5],
        ]) {
          expect(() =>
            db.run('INSERT INTO vortex_turn_baselines VALUES (?, ?, ?, ?)', row),
          ).toThrow();
        }
        expect(() =>
          db.run('INSERT INTO vortex_successful_analyses VALUES (?, ?)', ['invalid', -1]),
        ).toThrow();
        expect(() =>
          db.run('INSERT INTO vortex_successful_analyses VALUES (?, ?)', ['', 1]),
        ).toThrow();
        expect(() =>
          db.run('INSERT INTO vortex_analysis_locks VALUES (?, ?, ?, ?, ?)', [
            'invalid',
            'owner',
            -1,
            agent,
            'invalid',
          ]),
        ).toThrow();
        expect(() =>
          db.run('INSERT INTO vortex_analysis_locks VALUES (?, ?, ?, ?, ?)', [
            'invalid',
            '',
            1,
            agent,
            'invalid',
          ]),
        ).toThrow();
      });
      expect(queryState()).toEqual({ count: undefined, locks: 0, successful: 0 });
    }, 15000);

    it.each([-1, 4])(
      'skips analysis and preserves the database when its schema version is %i',
      async (version) => {
        await invoke();
        withDb((db) => db.run(`PRAGMA user_version = ${version}`));
        context.harness.cwd.writeFile('src/new.ts', BAD);
        const result = await invoke();
        expectSilentStop(result);
        expect(analyses()).toHaveLength(0);
        expect(withDb((db) => db.query('PRAGMA user_version').get())).toEqual({
          user_version: version,
        });
        expect(databaseFiles().some((name) => name.includes('.corrupted-'))).toBe(false);
      },
      30000,
    );

    it('skips analysis without overwriting data in an unversioned database', async () => {
      context.harness.cliHome.writeFile(DATABASE_PATH, '');
      withDb((db) => {
        db.run('CREATE TABLE existing_data (value TEXT)');
        db.run("INSERT INTO existing_data VALUES ('preserve me')");
      });
      context.harness.cwd.writeFile('src/new.ts', BAD);
      const result = await invoke();
      expectSilentStop(result);
      expect(analyses()).toHaveLength(0);
      expect(withDb((db) => db.query('SELECT * FROM existing_data').all())).toEqual([
        { value: 'preserve me' },
      ]);
      expect(withDb((db) => db.query('PRAGMA user_version').get())).toEqual({
        user_version: 0,
      });
    }, 15000);

    it.each([
      ['the counter table is missing', 'DROP TABLE vortex_analysis_counters'],
      ['the results table is missing', 'DROP TABLE vortex_successful_analyses'],
      ['the locks table is missing', 'DROP TABLE vortex_analysis_locks'],
      ['the turn baseline table is missing', 'DROP TABLE vortex_turn_baselines'],
      ['the turn edits table is missing', 'DROP TABLE vortex_turn_edits'],
      [
        'a required column is missing',
        'ALTER TABLE vortex_analysis_counters RENAME COLUMN updated_at TO wrong_column',
      ],
      [
        'the counter table has no primary key',
        `DROP TABLE vortex_analysis_counters;
     CREATE TABLE vortex_analysis_counters (agent TEXT NOT NULL, session_id TEXT NOT NULL,
       analysis_count INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
      ],
      [
        'lock tokens can be null',
        `DROP TABLE vortex_analysis_locks;
     CREATE TABLE vortex_analysis_locks (fingerprint TEXT PRIMARY KEY NOT NULL, lock_token TEXT,
       lock_expires_at INTEGER NOT NULL, agent TEXT NOT NULL, session_id TEXT NOT NULL)`,
      ],
      [
        'the attempt count column has the wrong type',
        `DROP TABLE vortex_analysis_counters;
     CREATE TABLE vortex_analysis_counters (agent TEXT NOT NULL, session_id TEXT NOT NULL,
       analysis_count TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (agent, session_id))`,
      ],
    ])(
      'skips analysis and preserves the database when %s',
      async (_description, sql) => {
        await invoke();
        withDb((db) => db.exec(sql));
        const schema = () =>
          withDb((db) => db.query('SELECT name, sql FROM sqlite_master ORDER BY name').all());
        const before = schema();
        context.harness.cwd.writeFile('src/new.ts', BAD);
        const result = await invoke();
        expectSilentStop(result);
        expect(analyses()).toHaveLength(0);
        expect(schema()).toEqual(before);
        expect(databaseFiles().some((name) => name.includes('.corrupted-'))).toBe(false);
      },
      30000,
    );

    it.each([
      ['a file blocks creation of the database directory', 'db/hooks'],
      ['the database path is a directory', 'db/hooks/stop-hook-vortex-analysis.db/marker'],
    ])(
      'allows stopping when %s',
      async (_description, path) => {
        context.harness.cliHome.writeFile(path, 'conflicting entry');
        context.harness.cwd.writeFile('src/new.ts', BAD);
        const result = await invoke();
        expectSilentStop(result);
        expect(analyses()).toHaveLength(0);
      },
      15000,
    );

    it('skips analysis while the database is locked and retries after it is unlocked', async () => {
      await invoke();
      const blocker = new Database(context.harness.cliHome.file(DATABASE_PATH).path);
      context.harness.cwd.writeFile('src/new.ts', BAD);
      blocker.run('BEGIN IMMEDIATE');
      try {
        const result = await invoke();
        expectSilentStop(result);
        expect(analyses()).toHaveLength(0);
        expect(databaseFiles().some((name) => name.includes('.corrupted-'))).toBe(false);
      } finally {
        blocker.run('ROLLBACK');
        blocker.close();
      }
      expectContinuation(await invoke());
      expect(queryState()).toEqual({ count: 1, locks: 0, successful: 1 });
    }, 30000);

    it('removes the new lock if saving the attempt count fails', async () => {
      await invoke();
      withDb((db) =>
        db.run(`CREATE TRIGGER fail_counter BEFORE INSERT ON vortex_analysis_counters
      BEGIN SELECT RAISE(ABORT, 'Test counter write failure'); END`),
      );
      context.harness.cwd.writeFile('src/new.ts', BAD);
      const result = await invoke();
      expectSilentStop(result);
      expect(analyses()).toHaveLength(0);
      expect(queryState()).toEqual({ count: undefined, locks: 0, successful: 0 });
      withDb((db) => db.run('DROP TRIGGER fail_counter'));
      expectContinuation(await invoke());
      expect(queryState()).toEqual({ count: 1, locks: 0, successful: 1 });
    }, 30000);

    it.each([
      ['analysis result', 'vortex_successful_analyses'],
      ['attempt count', 'vortex_analysis_counters'],
    ])(
      'keeps the lock and cached results unchanged when saving the %s fails',
      async (_description, table) => {
        context.harness.cwd.writeFile('src/new.ts', GOOD);
        context.response.issues = [];
        expectSilentStop(await invoke());
        const cachedResults = () =>
          withDb((db) => db.query('SELECT * FROM vortex_successful_analyses').all());
        const before = cachedResults();
        context.harness.cwd.writeFile('src/new.ts', BAD);
        context.response.issues = [{ ...ISSUE }];
        let locks: ReturnType<typeof readLocks> = [];
        const result = await whileAnalysisRuns(() => {
          locks = readLocks();
          withDb((db) =>
            db.run(`CREATE TRIGGER fail_completion BEFORE INSERT ON ${table}
            BEGIN SELECT RAISE(ABORT, 'Test completion write failure'); END`),
          );
        });
        expectSilentStop(result);
        expect(analyses()).toHaveLength(2);
        expect(queryState()).toEqual({ count: 1, locks: 1, successful: 1 });
        expect(readLocks()).toEqual(locks);
        expect(cachedResults()).toEqual(before);
      },
      30000,
    );

    it('allows stopping after corruption and analyzes on a later invocation', async () => {
      context.harness.cwd.writeFile('src/new.ts', BAD);
      context.harness.cliHome.writeFile(DATABASE_PATH, 'corrupt database');
      expectSilentStop(await invoke());
      expect(analyses()).toHaveLength(0);
      expect(queryState()).toEqual({ count: undefined, locks: 0, successful: 0 });
      const result = await invoke();
      expectContinuation(result);
      expect(analyses()).toHaveLength(1);
      expect(queryState()).toEqual({ count: 1, locks: 0, successful: 1 });
      expect(
        readdirSync(context.harness.cliHome.file('db/hooks').path).some((name) =>
          name.startsWith('stop-hook-vortex-analysis.db.corrupted-'),
        ),
      ).toBe(true);
    }, 15000);

    it('allows stopping when corruption recurs across hook invocations', async () => {
      context.harness.cwd.writeFile('src/new.ts', BAD);
      for (let attempt = 0; attempt < 4; attempt++) {
        context.harness.cliHome.writeFile(DATABASE_PATH, 'corrupt database');
        expectSilentStop(await invoke());
        expect(analyses()).toHaveLength(0);
        expect(queryState()).toEqual({ count: undefined, locks: 0, successful: 0 });
      }
    }, 30000);
  });
}
