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

import { symlinkSync } from 'node:fs';

import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';

const DB_PATH = 'db/hooks/stop-hook-vortex-analysis.db';
const privateText = 'edit payload must stay out of persistence and console output';

describe('sonar hook cursor-after-file-edit', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.cwd.writeFile('src/changed.ts', 'export const value = 1;');
  });
  afterEach(async () => {
    await harness.dispose();
  });

  const event = () => ({
    conversation_id: 'chat',
    generation_id: 'gen',
    file_path: harness.cwd.file('src/changed.ts').path,
    edits: [{ old_string: 'before', new_string: privateText }],
  });

  async function record(stdin: string) {
    const result = await harness.runWithStdin('hook cursor-after-file-edit', stdin);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toContain(privateText);
  }

  it('records one canonical path per conversation and generation without credentials', async () => {
    const payload = event();
    const alias = harness.cwd.dir('alias');
    symlinkSync(harness.cwd.dir('src').path, alias.path, 'junction');
    await record(
      JSON.stringify({
        ...payload,
        generation_id: 'next',
        file_path: alias.file('changed.ts').path,
      }),
    );
    const uriPath = payload.file_path.replaceAll('\\', '/').replace(/^([a-z]:)/i, '/$1');
    await record(JSON.stringify(payload));
    await record(
      JSON.stringify({ ...payload, file_path: uriPath.replace('changed.ts', './changed.ts') }),
    );
    await record(JSON.stringify({ ...payload, conversation_id: 'other' }));
    const db = new Database(harness.cliHome.file(DB_PATH).path, { readonly: true });
    try {
      const rows = db
        .query('SELECT * FROM vortex_turn_edits ORDER BY session_id, generation_id')
        .all();
      const edit = {
        agent: 'cursor',
        session_id: 'chat',
        generation_id: 'gen',
        path: payload.file_path,
      };
      expect(rows).toMatchObject([
        edit,
        { ...edit, generation_id: 'next' },
        { ...edit, session_id: 'other' },
      ]);
      expect(JSON.stringify(rows)).not.toContain(privateText);
    } finally {
      db.close(true);
    }
  }, 20_000);

  it('ignores missing identifiers, malformed inputs and unsafe paths without opening the database', async () => {
    const backend = harness.newFakeObservabilityServer();
    await record('invalid JSON');
    for (const extra of [
      { conversation_id: ' ' },
      { conversation_id: 42 },
      { generation_id: undefined },
      { generation_id: 'bad\0id' },
      { file_path: undefined },
      { file_path: 'relative.ts' },
      { file_path: harness.cwd.file('missing.ts').path },
      { file_path: harness.cwd.path },
      { file_path: harness.cwd.path + '/../outside.ts' },
    ])
      await record(JSON.stringify({ ...event(), ...extra }));
    expect(harness.cliHome.file(DB_PATH).exists()).toBe(false);
    expect(backend.sentryEvents).toBeEmpty();
  }, 20_000);

  it.skipIf(process.platform === 'win32')('ignores edits to a symlink', async () => {
    const link = harness.cwd.file('link.ts').path;
    symlinkSync(event().file_path, link);
    await record(JSON.stringify({ ...event(), file_path: link }));
    expect(harness.cliHome.file(DB_PATH).exists()).toBe(false);
  });

  it('reports a database failure without blocking the edit or exposing the payload', async () => {
    const backend = harness.newFakeObservabilityServer();
    harness.cliHome.writeFile('db/hooks', 'not a directory');
    const payload = { ...event(), conversation_id: 'private-chat', generation_id: 'private-turn' };
    await record(JSON.stringify(payload));
    expect(backend.sentryEvents).toHaveLength(1);
    expect(backend.sentryEvents[0].tags?.error_code).toBeDefined();
    const report = JSON.stringify(backend.sentryEvents[0]);
    expect(report).not.toContain(payload.conversation_id);
    expect(report).not.toContain(payload.generation_id);
    expect(report).not.toContain('changed.ts');
    expect(report).not.toContain(privateText);
  });

  it('does not report temporary database contention', async () => {
    const backend = harness.newFakeObservabilityServer();
    const payload = JSON.stringify(event());
    await record(payload);
    using db = new Database(harness.cliHome.file(DB_PATH).path);
    db.run('BEGIN IMMEDIATE');
    await record(payload);
    expect(backend.sentryEvents).toBeEmpty();
  }, 15_000);
});
