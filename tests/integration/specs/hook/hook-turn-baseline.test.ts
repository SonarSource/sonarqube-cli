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

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';
import type {
  FakeSonarQubeServer,
  SqaaResponseConfig,
} from '../../harness/fake-sonarqube-server.ts';
import { parseSqaaRequestBody } from '../analyze/sqaa-request-helpers.ts';
import { git, initGitRepo } from './git-test-helpers.ts';

const DB_PATH = 'db/hooks/stop-hook-vortex-analysis.db';
const BAD = 'export const bad = (n: number) => n === NaN;\n';

describe('Claude turn baselines', () => {
  let harness: TestHarness;
  let server: FakeSonarQubeServer;
  let response: SqaaResponseConfig;
  let initial: string;
  beforeEach(async () => {
    harness = await TestHarness.create();
    initGitRepo(harness.cwd.path);
    harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=project\n');
    harness.cwd.writeFile('src/tracked.ts', 'export const value = 1;\n');
    git(['add', '.'], harness.cwd.path);
    git(['commit', '-m', 'initial'], harness.cwd.path);
    initial = git(['rev-parse', 'HEAD'], harness.cwd.path);
    response = {
      issues: [{ rule: 'typescript:S2688', message: 'Use Number.isNaN.', startLine: 1 }],
    };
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
  function invoke(event: 'start' | 'stop', extra = {}) {
    return harness.runWithStdin(
      `hook agent-${event === 'start' ? 'turn-start' : 'stop'} --agent claude`,
      JSON.stringify({ session_id: 'session', cwd: harness.cwd.path, ...extra }),
    );
  }
  function withDb<T>(operation: (db: Database) => T): T {
    const db = new Database(harness.cliHome.file(DB_PATH).path);
    try {
      return operation(db);
    } finally {
      db.close(true);
    }
  }
  function baseline() {
    return withDb(
      (db) =>
        db
          .query<{ baseline_sha: string }, []>('SELECT baseline_sha FROM vortex_turn_baselines')
          .get()?.baseline_sha,
    );
  }
  function commitBad() {
    harness.cwd.writeFile('src/tracked.ts', BAD);
    git(['add', '.'], harness.cwd.path);
    git(['commit', '-m', 'agent change'], harness.cwd.path);
  }
  function analyses() {
    return server.getRecordedRequests().filter(({ path }) => path.endsWith('/analyses'));
  }
  it('analyzes committed edits and retains the baseline through a blocking retry', async () => {
    expect((await invoke('start')).stdout).toBe('');
    commitBad();
    expect(git(['status', '--porcelain'], harness.cwd.path)).toBe('');
    const blocked = await invoke('stop');
    expect(JSON.parse(blocked.stdout)).toMatchObject({
      decision: 'block',
      reason: expect.stringContaining('Use Number.isNaN.'),
    });
    expect(analyses().length).toBeGreaterThan(0);
    expect(baseline()).toBe(initial);
    expect((await invoke('start', { hook_event_name: 'UserPromptSubmit' })).exitCode).toBe(0);
    expect(baseline()).toBe(initial);
    harness.cwd.writeFile('src/tracked.ts', 'export const fixed = Number.isNaN(1);\n');
    response.issues = [];
    expect((await invoke('stop', { stop_hook_active: true })).stdout).toBe('');
    expect(baseline()).toBeUndefined();
  }, 30000);
  it('preserves Stop output when baseline cleanup fails', async () => {
    await invoke('start');
    withDb((db) =>
      db.run(
        `CREATE TRIGGER fail_turn_baseline_cleanup BEFORE DELETE ON vortex_turn_baselines
        BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END`,
      ),
    );

    const result = await invoke('stop');

    expect(result.stdout).toBe('');
  });
  it('does not read stdin for non-Claude turn starts', async () => {
    const result = await harness.runWithStdin('hook agent-turn-start --agent codex', '{');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
  });
  it.skipIf(process.platform === 'win32')(
    'analyzes a single Bash edit-and-commit call (requires POSIX Bash)',
    async () => {
      await invoke('start');
      const edited = Bun.spawnSync(
        [
          'bash',
          '-c',
          "printf '%s\\n' 'export const bad = (n: number) => n === NaN;' > src/tracked.ts && git add src/tracked.ts && git commit -m agent-change",
        ],
        { cwd: harness.cwd.path },
      );
      expect(edited.exitCode).toBe(0);
      expect(analyses()).toHaveLength(0);
      expect(JSON.parse((await invoke('stop')).stdout).decision).toBe('block');
      expect(analyses().length).toBeGreaterThan(0);
    },
  );
  it('keeps the baseline when a subagent report or concurrent Stop arrives during analysis', async () => {
    await invoke('start');
    commitBad();
    const received = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    response.beforeSqaaResponse = async () => {
      received.resolve();
      await release.promise;
    };
    const stopping = invoke('stop');
    try {
      await Promise.race([
        received.promise,
        stopping.then(() => {
          throw new Error('Analysis did not start');
        }),
      ]);
      await invoke('start', {
        hook_event_name: 'UserPromptSubmit',
        prompt: 'Background subagent report',
      });
      expect(baseline()).toBe(initial);
      expect((await invoke('stop')).stdout).toBe('');
      expect(baseline()).toBe(initial);
    } finally {
      release.resolve();
      await stopping;
    }
    expect(baseline()).toBe(initial);
  }, 30000);
  it('opens a missing baseline during an older analysis and preserves it when that Stop finishes', async () => {
    await invoke('stop');
    expect(baseline()).toBeUndefined();
    harness.cwd.writeFile('src/tracked.ts', BAD);
    const received = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    response.beforeSqaaResponse = async () => {
      received.resolve();
      await release.promise;
    };
    const stopping = invoke('stop');
    try {
      await Promise.race([
        received.promise,
        stopping.then(() => {
          throw new Error('Analysis did not start');
        }),
      ]);
      expect((await invoke('start')).stdout).toBe('');
      expect(baseline()).toBe(initial);
      commitBad();
      expect((await invoke('start')).stdout).toBe('');
      expect(baseline()).toBe(initial);
      response.issues = [];
    } finally {
      release.resolve();
      await stopping;
    }
    expect(baseline()).toBe(initial);
    expect((await invoke('stop')).stdout).toBe('');
    expect(baseline()).toBeUndefined();
  }, 30000);
  it('keeps uncommitted and untracked files in the turn scope', async () => {
    await invoke('start');
    harness.cwd.writeFile('src/new.ts', BAD);
    expect(JSON.parse((await invoke('stop')).stdout).decision).toBe('block');
    expect(baseline()).toBe(initial);
  });
  function configureUpstream() {
    git(['update-ref', 'refs/remotes/origin/main', initial], harness.cwd.path);
    git(['config', 'remote.origin.url', '.'], harness.cwd.path);
    git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], harness.cwd.path);
    const branch = git(['branch', '--show-current'], harness.cwd.path);
    git(['config', `branch.${branch}.remote`, 'origin'], harness.cwd.path);
    git(['config', `branch.${branch}.merge`, 'refs/heads/main'], harness.cwd.path);
  }
  it.each(['start', 'stop'] as const)('is silent outside Git on %s', async (event) => {
    expect((await invoke(event, { cwd: harness.userHome.path })).stdout).toBe('');
    expect(analyses()).toHaveLength(0);
  });
  it.each(['start', 'stop'] as const)('is silent with an unborn HEAD on %s', async (event) => {
    initGitRepo(harness.userHome.path);
    expect((await invoke(event, { cwd: harness.userHome.path })).stdout).toBe('');
    expect(analyses()).toHaveLength(0);
  });
  it('is silent without authentication', async () => {
    harness.state().clearAuth();
    expect((await invoke('stop')).stdout).toBe('');
    expect(analyses()).toHaveLength(0);
  });
  it.each(['no connection', 'no working directory'])(
    'does not read or close a baseline before the %s guard',
    async (guard) => {
      await invoke('start');
      withDb((db) => db.run('UPDATE vortex_turn_baselines SET created_at = 0'));
      if (guard === 'no connection') harness.state().clearAuth();

      expect(
        (await invoke('stop', guard === 'no working directory' ? { cwd: '' } : {})).stdout,
      ).toBe('');
      expect(baseline()).toBe(initial);
      expect(analyses()).toHaveLength(0);
    },
  );
  it('does not read baseline state for an agent without that capability', async () => {
    await invoke('start');
    withDb((db) => {
      db.run('UPDATE vortex_turn_baselines SET created_at = 0');
      db.run(`CREATE TRIGGER fail_baseline_read BEFORE DELETE ON vortex_turn_baselines
        BEGIN SELECT RAISE(ABORT, 'baseline read not supported'); END`);
    });
    harness.cwd.writeFile('src/tracked.ts', BAD);

    const result = await harness.runWithStdin(
      'hook agent-stop --agent codex',
      JSON.stringify({ session_id: 'session', cwd: harness.cwd.path }),
    );

    expect(JSON.parse(result.stdout).decision).toBe('block');
    expect(baseline()).toBe(initial);
    expect(analyses().length).toBeGreaterThan(0);
  });
  it('is silent when recording a baseline fails', async () => {
    await invoke('start');
    withDb((db) => {
      db.run('DELETE FROM vortex_turn_baselines');
      db.run(`CREATE TRIGGER fail_turn_baseline_open BEFORE INSERT ON vortex_turn_baselines
        BEGIN SELECT RAISE(ABORT, 'open failed'); END`);
    });
    expect((await invoke('start')).stdout).toBe('');
    expect(baseline()).toBeUndefined();
  });
  it.each(['missing', 'non-ancestor'] as const)(
    'falls back from a %s baseline and closes that row',
    async (kind) => {
      await invoke('start');
      configureUpstream();
      commitBad();
      const stale =
        kind === 'missing' ? 'f'.repeat(40) : git(['rev-parse', 'HEAD'], harness.cwd.path);
      withDb((db) => db.run('UPDATE vortex_turn_baselines SET baseline_sha = ?', [stale]));
      if (kind === 'non-ancestor') git(['reset', '--hard', initial], harness.cwd.path);
      harness.cwd.writeFile('src/tracked.ts', BAD);
      harness.cwd.writeFile('src/untracked.ts', BAD);
      const blocked = await invoke('stop');
      expect(JSON.parse(blocked.stdout).decision).toBe('block');
      const paths = parseSqaaRequestBody(analyses()[0].body).files?.map(({ path }) => path);
      expect(paths).toContain('src/tracked.ts');
      expect(paths).toContain('src/untracked.ts');
      expect(baseline()).toBe(stale);
      response.issues = [];
      harness.cwd.writeFile('src/tracked.ts', BAD + '// refreshed\n');
      expect((await invoke('stop')).stdout).toBe('');
      expect(baseline()).toBeUndefined();
      expect(analyses().length).toBeGreaterThan(0);
    },
    30000,
  );
  it('explains an unreachable baseline without claiming that its row is absent', async () => {
    await invoke('start');
    withDb((db) => db.run('UPDATE vortex_turn_baselines SET baseline_sha = ?', ['f'.repeat(40)]));
    const result = await invoke('stop');
    expect(JSON.parse(result.stdout).systemMessage).toContain(
      'the turn baseline is no longer reachable and no upstream merge-base is available',
    );
    expect(baseline()).toBeUndefined();
  });
  it('uses the upstream merge-base when no baseline exists', async () => {
    configureUpstream();
    commitBad();
    expect(JSON.parse((await invoke('stop')).stdout).decision).toBe('block');
    expect(analyses().length).toBeGreaterThan(0);
  });
  it('explains missing upstream and never acquires a lock for an empty turn', async () => {
    const result = await invoke('stop');
    expect(JSON.parse(result.stdout).systemMessage).toContain('no turn baseline or upstream');
    expect(
      withDb(
        (db) =>
          db
            .query<{ count: number }, []>('SELECT count(*) AS count FROM vortex_analysis_counters')
            .get()?.count,
      ),
    ).toBe(0);
    expect(analyses()).toHaveLength(0);
  });
  it('explains a committed change with no analyzable files', async () => {
    await invoke('start');
    harness.cwd.writeFile('src/temporary.ts', BAD);
    git(['add', '.'], harness.cwd.path);
    git(['commit', '-m', 'add'], harness.cwd.path);
    git(['revert', '--no-edit', 'HEAD'], harness.cwd.path);
    expect(JSON.parse((await invoke('stop')).stdout).systemMessage).toContain('HEAD moved');
    expect(baseline()).toBeUndefined();
  });
  it('expires baselines after 24 hours and opens a new one', async () => {
    await invoke('start');
    commitBad();
    withDb((db) => db.run('UPDATE vortex_turn_baselines SET created_at = 0'));
    await invoke('start');
    expect(baseline()).toBe(git(['rev-parse', 'HEAD'], harness.cwd.path));
  });
  it('closes the baseline at the analysis limit', async () => {
    await invoke('start');
    for (let index = 0; index < 3; index++) {
      harness.cwd.writeFile('src/tracked.ts', BAD + `// revision ${index}\n`);
      expect(JSON.parse((await invoke('stop')).stdout).decision).toBe('block');
      expect(baseline()).toBe(initial);
    }
    harness.cwd.writeFile('src/tracked.ts', BAD + '// final revision\n');
    expect((await invoke('stop')).stdout).toBe('');
    expect(baseline()).toBeUndefined();
  }, 30000);
});
