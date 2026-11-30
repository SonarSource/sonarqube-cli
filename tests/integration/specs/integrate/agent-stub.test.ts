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

import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'bun:test';

import { spawnProcessWithTimeout } from '@/core/process/process.ts';

import { ISOLATED_CLI_SPAWN_ENV } from '../../../_common/isolated-cli-env.ts';
import { IS_WINDOWS } from '../../harness/platform.ts';
import { installRecordingStub } from '../../harness/recording-stub.ts';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('linked agent stubs share the runtime while preserving separate responses', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sonar-linked-stub-test-'));
  directories.push(directory);
  const fixture = join(
    import.meta.dir,
    '../../resources',
    IS_WINDOWS ? 'recording-stub.exe' : 'recording-stub',
  );
  const source = statSync(fixture);

  for (const name of ['claude', 'codex']) {
    const executable = join(directory, IS_WINDOWS ? `${name}.exe` : name);
    installRecordingStub(
      executable,
      {
        invocationsFile: join(directory, `${name}.jsonl`),
        fallback: { stdout: name },
      },
      { linkBinary: true },
    );
    const linked = statSync(executable);
    if (source.dev === linked.dev) expect(linked.ino).toBe(source.ino);

    const result = await spawnProcessWithTimeout(
      executable,
      ['plugin', 'list'],
      {
        env: ISOLATED_CLI_SPAWN_ENV,
        stdin: 'ignore',
        killProcessTree: true,
      },
      5000,
      'Linked stub timed out',
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(name);
  }
});
