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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  claudeManagedSettingsRoot,
  detectClaudeManagedHooks,
} from '@/core/host/environment/claude-managed-settings.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'claude-managed-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});
function write(settings: unknown, file = 'managed-settings.json') {
  writeFileSync(join(root, file), JSON.stringify(settings));
}
function detect() {
  return detectClaudeManagedHooks({ rootDirectory: root });
}

describe('Claude managed hook settings', () => {
  it.each([
    ['darwin', '/Library/Application Support/ClaudeCode'],
    ['linux', '/etc/claude-code'],
    ['win32', String.raw`C:\Program Files\ClaudeCode`],
  ] as const)('resolves %s and reads its injected root', (platform, expected) => {
    expect(claudeManagedSettingsRoot(platform)).toBe(expected);
    write({ allowManagedHooksOnly: true });
    expect(detectClaudeManagedHooks({ platform, rootDirectory: root })).toMatchObject({
      blocked: true,
      settings: {
        allowManagedHooksOnly: { state: 'on', source: join(root, 'managed-settings.json') },
      },
    });
  });
  it('distinguishes missing values from explicit false', () => {
    expect(detect().settings.allowManagedHooksOnly).toEqual({ state: 'not-found' });
    write({ unrelated: true });
    expect(detect().settings.allowManagedHooksOnly?.state).toBe('not-found');
    write({ allowManagedHooksOnly: false });
    expect(detect()).toMatchObject({
      blocked: false,
      settings: { allowManagedHooksOnly: { state: 'off' } },
    });
  });
  it.each(['allowManagedHooksOnly', 'disableAllHooks'] as const)(
    'merges %s in file order with winning-source attribution',
    (key) => {
      write({ [key]: true });
      mkdirSync(join(root, 'managed-settings.d'));
      // Create files out of order to exercise alphabetical merge rather than directory order.
      write({ [key]: false }, 'managed-settings.d/z.json');
      write({ [key]: true }, 'managed-settings.d/a.json');
      expect(detect()).toMatchObject({
        blocked: false,
        settings: { [key]: { state: 'off', source: join(root, 'managed-settings.d/z.json') } },
      });
      write({ [key]: 'true' }, 'managed-settings.d/z.json');
      expect(detect()).toMatchObject({
        blocked: true,
        blockingSetting: key,
        settings: { [key]: { state: 'on', source: join(root, 'managed-settings.d/z.json') } },
      });
    },
  );
  it('ignores hidden and non-JSON files', () => {
    write({ allowManagedHooksOnly: false });
    mkdirSync(join(root, 'managed-settings.d'));
    write({ allowManagedHooksOnly: true }, 'managed-settings.d/.hidden.json');
    write({ disableAllHooks: true }, 'managed-settings.d/ignored.txt');
    expect(detect()).toMatchObject({
      blocked: false,
      settings: {
        allowManagedHooksOnly: { state: 'off', source: join(root, 'managed-settings.json') },
        disableAllHooks: { state: 'not-found' },
      },
    });
  });
  it.each([true, false, 'true', 'false'])('accepts recognized Boolean %s', (value) => {
    write({ allowManagedHooksOnly: value });
    const enabled = value === true || value === 'true';
    expect(detect()).toMatchObject({
      blocked: enabled,
      settings: {
        allowManagedHooksOnly: {
          state: enabled ? 'on' : 'off',
          source: join(root, 'managed-settings.json'),
        },
      },
    });
  });
  it('does not erase a recognized value with an invalid later value', () => {
    write({ allowManagedHooksOnly: true });
    mkdirSync(join(root, 'managed-settings.d'));
    write({ allowManagedHooksOnly: 0 }, 'managed-settings.d/a.json');
    writeFileSync(join(root, 'managed-settings.d/z.json'), '{invalid');
    expect(detect()).toMatchObject({
      blocked: true,
      settings: {
        allowManagedHooksOnly: { state: 'on', source: join(root, 'managed-settings.json') },
      },
    });
  });
  it.each(['null', '[]', 'true', '{invalid', '{"allowManagedHooksOnly":"invalid"}'])(
    'ignores invalid settings %s',
    (text) => {
      writeFileSync(join(root, 'managed-settings.json'), text);
      expect(detect()).toMatchObject({
        blocked: false,
        settings: { allowManagedHooksOnly: { state: 'not-found' } },
      });
    },
  );
  it('ignores an unreadable file and still reads drop-ins', () => {
    mkdirSync(join(root, 'managed-settings.json'));
    expect(detect().settings.allowManagedHooksOnly?.state).toBe('not-found');
    mkdirSync(join(root, 'managed-settings.d'));
    write({ allowManagedHooksOnly: true }, 'managed-settings.d/policy.json');
    expect(detect().blocked).toBe(true);
  });
  it('detects disableAllHooks independently and gives it priority', () => {
    write({ disableAllHooks: 'true', allowManagedHooksOnly: 'false' });
    expect(detect()).toMatchObject({
      blocked: true,
      blockingSetting: 'disableAllHooks',
      settings: { allowManagedHooksOnly: { state: 'off' } },
    });
    write({ disableAllHooks: true, allowManagedHooksOnly: true });
    expect(detect().blockingSetting).toBe('disableAllHooks');
  });
  it('does not block hooks from a force-enabled Sonar plugin', () => {
    write({
      allowManagedHooksOnly: true,
      enabledPlugins: { 'sonarqube@claude-plugins-official': true },
    });
    expect(detect()).toMatchObject({
      blocked: false,
      settings: { allowManagedHooksOnly: { state: 'on' } },
    });
  });
  it('does not exempt a force-enabled plugin from disableAllHooks', () => {
    write({
      allowManagedHooksOnly: true,
      disableAllHooks: true,
      enabledPlugins: { 'sonarqube@claude-plugins-official': true },
    });
    expect(detect()).toMatchObject({ blocked: true, blockingSetting: 'disableAllHooks' });
  });
});
