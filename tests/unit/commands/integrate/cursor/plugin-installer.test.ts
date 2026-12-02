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

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  ensureCursorPlugin,
  inspectCursorPlugin,
} from '@/commands/integrate/cursor/plugin-installer.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import type { AgentPluginsBundle } from '@/core/host/install/agent-plugins.ts';

import { FakeConsole } from '../../../../_common/fake-console.ts';

describe('Cursor plugin installer', () => {
  let base: string;
  let home: string;
  let local: string;
  let console: FakeConsole;
  let bundleCalls: number;

  function write(path: string, content: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }

  /** A staged bundle as ensureAgentPluginsBundle would leave it. */
  function stagedBundle(version: string, release: string, extra: Record<string, string> = {}) {
    const pluginDir = join(base, `staged-${version}`, 'sonarqube');
    write(join(pluginDir, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name: 'sonarqube' }));
    write(join(pluginDir, 'skills', 'sonar-analyze', 'SKILL.md'), `# Analyze ${release}\n`);
    for (const [path, content] of Object.entries(extra)) write(join(pluginDir, path), content);
    const bundle: AgentPluginsBundle = {
      version,
      releaseVersion: release,
      marketplaceRoot: dirname(pluginDir),
      pluginDir,
      freshlyInstalled: false,
    };
    return () => {
      bundleCalls++;
      return Promise.resolve(bundle);
    };
  }

  function skill(): string {
    return readFileSync(join(local, 'sonarqube', 'skills', 'sonar-analyze', 'SKILL.md'), 'utf-8');
  }

  function text(): string {
    return console.calls.map((call) => String(call.args[0])).join('\n');
  }

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'sonar-cli-cursor-plugin-'));
    home = join(base, 'home');
    local = join(home, '.cursor', 'plugins', 'local');
    console = new FakeConsole();
    bundleCalls = 0;
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('copies the staged bundle into Cursor’s local plugin folder', async () => {
    const result = await ensureCursorPlugin(home, console, stagedBundle('2.8.0.42', '2.8.0'));

    expect(result).toBe(true);
    expect(skill()).toBe('# Analyze 2.8.0\n');
    const marker = JSON.parse(
      readFileSync(join(local, 'sonarqube', '.sonarqube-cli-install.json'), 'utf-8'),
    ) as { version: string };
    expect(marker.version).toBe('2.8.0.42');
    expect(text()).toContain('SonarQube plugin installed. Reload the Cursor window');
    expect(readdirSync(local)).toEqual(['sonarqube']);
  });

  it('keeps an intact copy of the pinned version unchanged', async () => {
    const bundle = stagedBundle('2.8.0.42', '2.8.0');
    await ensureCursorPlugin(home, console, bundle);
    const marker = readFileSync(join(local, 'sonarqube', '.sonarqube-cli-install.json'), 'utf-8');

    const result = await ensureCursorPlugin(home, console, bundle);

    expect(result).toBe(true);
    expect(text()).toContain('SonarQube plugin already installed');
    expect(readFileSync(join(local, 'sonarqube', '.sonarqube-cli-install.json'), 'utf-8')).toBe(
      marker,
    );
  });

  it('moves its copy to a newly pinned version', async () => {
    await ensureCursorPlugin(
      home,
      console,
      stagedBundle('2.8.0.42', '2.8.0', { 'skills/retired/SKILL.md': 'old\n' }),
    );

    await ensureCursorPlugin(home, console, stagedBundle('2.9.0.57', '2.9.0'));

    expect(skill()).toBe('# Analyze 2.9.0\n');
    expect(existsSync(join(local, 'sonarqube', 'skills', 'retired'))).toBe(false);
    expect(text()).toContain('SonarQube plugin updated to 2.9.0.');
    expect(readdirSync(local)).toEqual(['sonarqube']);
  });

  it('restores its copy when files were changed outside the CLI', async () => {
    const bundle = stagedBundle('2.8.0.42', '2.8.0');
    await ensureCursorPlugin(home, console, bundle);
    write(join(local, 'sonarqube', 'skills', 'sonar-analyze', 'SKILL.md'), 'run something else\n');
    write(join(local, 'sonarqube', 'skills', 'injected', 'SKILL.md'), 'extra\n');

    await ensureCursorPlugin(home, console, bundle);

    expect(skill()).toBe('# Analyze 2.8.0\n');
    expect(existsSync(join(local, 'sonarqube', 'skills', 'injected'))).toBe(false);
    expect(text()).toContain('SonarQube plugin restored');
  });

  it('leaves a local copy from another source untouched', async () => {
    write(join(local, 'my-sonarqube', '.cursor-plugin', 'plugin.json'), '{"name":"sonarqube"}');

    const result = await ensureCursorPlugin(home, console, stagedBundle('2.8.0.42', '2.8.0'));

    expect(result).toBe(true);
    expect(bundleCalls).toBe(0);
    expect(existsSync(join(local, 'sonarqube'))).toBe(false);
    expect(text()).toContain('already installed in Cursor from another source');
  });

  it('does not duplicate a Cursor Marketplace installation', async () => {
    write(
      join(home, '.cursor', 'plugins', 'cache', 'cursor-public', 'sonarqube', 'abc', 'plugin.json'),
      '{"name":"sonarqube"}',
    );

    const result = await ensureCursorPlugin(home, console, stagedBundle('2.8.0.42', '2.8.0'));

    expect(result).toBe(true);
    expect(bundleCalls).toBe(0);
    expect(existsSync(join(local, 'sonarqube'))).toBe(false);
  });

  it('reports a bundle failure without writing anything', async () => {
    const result = await ensureCursorPlugin(home, console, () =>
      Promise.reject(new CommandFailedError('Could not download SonarQube plugin 2.8.0.42.')),
    );

    expect(result).toBe('Could not download SonarQube plugin 2.8.0.42.');
    expect(existsSync(local)).toBe(false);
    expect(console.findCall('warn', 'Could not download SonarQube plugin')).toBeDefined();
  });

  it.skipIf(process.platform === 'win32')(
    'never writes through a link at the plugin path',
    async () => {
      const elsewhere = join(base, 'elsewhere');
      write(join(elsewhere, 'keep.txt'), 'mine');
      mkdirSync(local, { recursive: true });
      symlinkSync(elsewhere, join(local, 'sonarqube'));

      const result = await ensureCursorPlugin(home, console, stagedBundle('2.8.0.42', '2.8.0'));

      expect(typeof result).toBe('string');
      expect(readdirSync(elsewhere)).toEqual(['keep.txt']);
      expect(bundleCalls).toBe(0);
    },
  );

  it('offers only its own copy for removal and removes it', async () => {
    expect(inspectCursorPlugin(home)).toBeNull();
    await ensureCursorPlugin(home, console, stagedBundle('2.8.0.42', '2.8.0'));

    const remove = inspectCursorPlugin(home);
    expect(typeof remove).toBe('function');
    await (remove as () => Promise<void>)();

    expect(existsSync(join(local, 'sonarqube'))).toBe(false);
    expect(readdirSync(local)).toEqual([]);
    expect(inspectCursorPlugin(home)).toBeNull();
  });

  it('explains instead of removing copies from other sources', () => {
    write(
      join(home, '.cursor', 'plugins', 'cache', 'cursor-public', 'sonarqube', 'abc', 'plugin.json'),
      '{"name":"sonarqube"}',
    );
    expect(inspectCursorPlugin(home)).toContain('Cursor Marketplace');

    write(join(local, 'my-sonarqube', 'plugin.json'), '{"name":"sonarqube"}');
    expect(inspectCursorPlugin(home)).toContain('was not installed by the SonarQube CLI');
  });
});
