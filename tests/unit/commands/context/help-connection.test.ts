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

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { resolveHelpConnection } from '@/commands/context/help-connection.ts';
import { ENV_SONAR_USER_HOME } from '@/core/config-constants.ts';
import { buildContextAugmentationEnv } from '@/core/host/context-augmentation-env.ts';
import { addOrUpdateConnection } from '@/core/state/state-manager.ts';
import { loadState, updateState } from '@/core/state/state-repository.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';
import { createKeychainTestHandle } from '../../core/host/keychain-test-handle.ts';

let homeDir: string;
let cwd: string;
const keychain = createKeychainTestHandle();

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'help-connection-home-'));
  cwd = mkdtempSync(join(tmpdir(), 'help-connection-cwd-'));
  process.env[ENV_SONAR_USER_HOME] = homeDir;
  keychain.setup();
});

afterEach(() => {
  keychain.teardown();
  delete process.env[ENV_SONAR_USER_HOME];
  rmSync(homeDir, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe('resolveHelpConnection', () => {
  it('returns the saved active connection without needing a token in the keychain', async () => {
    const state = loadState();
    addOrUpdateConnection(state, 'https://sonarcloud.io', 'cloud', { orgKey: 'sonarsource' });
    updateState((latest) => {
      Object.assign(latest, state);
    });

    const connection = await resolveHelpConnection(cwd, new FakeConsole());

    expect(connection).toEqual({ organization: 'sonarsource', serverUrl: 'https://sonarcloud.io' });
  });

  it('returns undefined without a login or recorded config, instead of throwing', async () => {
    expect(await resolveHelpConnection(cwd, new FakeConsole())).toBeUndefined();
  });

  it('yields a help env with organization and URL but no token', async () => {
    const connection = await resolveHelpConnection(cwd, new FakeConsole());
    expect(connection).toBeUndefined();

    const env = await buildContextAugmentationEnv({
      organization: 'sonarsource',
      serverUrl: 'https://sonarcloud.io',
    });

    expect(env.SONAR_CONTEXT_ORGANIZATION).toBe('sonarsource');
    expect(env.SONAR_CONTEXT_URL).toBe('https://sonarcloud.io');
    expect(env.SONAR_CONTEXT_TOKEN).toBeUndefined();
  });
});
