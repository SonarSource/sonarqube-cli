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
function detect(hookPluginId?: string) {
  return detectClaudeManagedHooks({ rootDirectory: root, hookPluginId });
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
      managedHooksOnly: { state: 'on', source: join(root, 'managed-settings.json') },
    });
  });
  it('distinguishes missing values from explicit false', () => {
    expect(detect().managedHooksOnly).toEqual({ state: 'not-found' });
    write({ unrelated: true });
    expect(detect().managedHooksOnly.state).toBe('not-found');
    write({ allowManagedHooksOnly: false });
    expect(detect()).toMatchObject({ blocked: false, managedHooksOnly: { state: 'off' } });
  });
  it('detects disableAllHooks independently and gives it priority', () => {
    write({ disableAllHooks: true });
    expect(detect()).toMatchObject({
      blocked: true,
      blockingSetting: 'disableAllHooks',
      managedHooksOnly: { state: 'not-found' },
    });
    write({ disableAllHooks: true, allowManagedHooksOnly: true });
    expect(detect().blockingSetting).toBe('disableAllHooks');
  });
  it('a true value in any drop-in wins over false in another file', () => {
    write({ allowManagedHooksOnly: false });
    mkdirSync(join(root, 'managed-settings.d'));
    write({ allowManagedHooksOnly: true }, 'managed-settings.d/a.json');
    write({ allowManagedHooksOnly: false }, 'managed-settings.d/z.json');
    write({ disableAllHooks: true }, 'managed-settings.d/ignored.txt');
    expect(detect()).toMatchObject({
      blocked: true,
      blockingSetting: 'allowManagedHooksOnly',
      managedHooksOnly: { source: join(root, 'managed-settings.d/a.json') },
    });
  });
  it.each(['null', '[]', 'true', '{invalid', '{"allowManagedHooksOnly":"true"}'])(
    'ignores invalid settings %s',
    (text) => {
      writeFileSync(join(root, 'managed-settings.json'), text);
      expect(detect()).toMatchObject({ blocked: false, managedHooksOnly: { state: 'not-found' } });
    },
  );
  it('ignores an unreadable file and still reads drop-ins', () => {
    mkdirSync(join(root, 'managed-settings.json'));
    expect(detect().managedHooksOnly.state).toBe('not-found');
    mkdirSync(join(root, 'managed-settings.d'));
    write({ allowManagedHooksOnly: true }, 'managed-settings.d/policy.json');
    expect(detect().blocked).toBe(true);
  });
  it('allows only plugin-delivered hooks force-enabled by the exact ID', () => {
    write({
      allowManagedHooksOnly: true,
      enabledPlugins: { 'sonarqube@claude-plugins-official': true },
    });
    expect(detect().blocked).toBe(true);
    expect(detect('sonarqube@other-marketplace').blocked).toBe(true);
    expect(detect('sonarqube').blocked).toBe(true);
    expect(detect('sonarqube@claude-plugins-official').blocked).toBe(false);
    write({
      allowManagedHooksOnly: true,
      disableAllHooks: true,
      enabledPlugins: { 'sonarqube@claude-plugins-official': true },
    });
    expect(detect('sonarqube@claude-plugins-official').blocked).toBe(true);
  });
  it('does not allow a disabled plugin or another plugin with the same name', () => {
    write({
      allowManagedHooksOnly: true,
      enabledPlugins: { 'sonarqube@claude-plugins-official': false, 'sonarqube@other': true },
    });
    expect(detect('sonarqube@claude-plugins-official').blocked).toBe(true);
  });
  it('keeps the two settings independent', () => {
    write({ allowManagedHooksOnly: false, disableAllHooks: true });
    expect(detect()).toMatchObject({
      managedHooksOnly: { state: 'off' },
      blocked: true,
      blockingSetting: 'disableAllHooks',
    });
  });
});
