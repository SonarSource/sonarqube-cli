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

import { readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';
import type { Dir } from '../../harness/dir.ts';
import {
  cursorPluginBundle,
  FakePluginBundleServer,
} from '../../harness/fake-plugin-bundle-server.ts';
import { IS_WINDOWS } from '../../harness/platform.ts';
import { chooseCustomize } from './integrate-test-helpers.ts';

const MARKER = '.sonarqube-cli-install.json';

describe('Cursor plugin installation', () => {
  let harness: TestHarness;
  let bundles: FakePluginBundleServer;
  let local: Dir;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
    const server = await harness.newFakeServer().withAuthToken('tok').start();
    harness.withAuth(server.baseUrl(), 'tok');
    bundles = FakePluginBundleServer.start(cursorPluginBundle('2.8.0'));
    harness.withExtraEnv({ SONARQUBE_CLI_AGENT_PLUGINS_BUNDLE_URL: bundles.url() });
    local = harness.userHome.dir('.cursor', 'plugins', 'local');
  });

  afterEach(async () => {
    await bundles.stop();
    await harness.dispose();
  });

  function installedVersion(): string | undefined {
    const marker = local.file('sonarqube', MARKER);
    return marker.exists() ? (marker.asJson() as { version: string }).version : undefined;
  }

  function leftovers(): string[] {
    return local.exists() ? readdirSync(local.path).filter((name) => name.startsWith('.')) : [];
  }

  it('installs the latest bundle into Cursor’s local plugin folder', async () => {
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('     SonarQube plugin installed. Reload the Cursor window');
    expect(result.stdout).toContain('run /add-plugin sonarqube in Cursor');
    expect(result.stdout).not.toContain('Plugin setup remaining');
    expect(local.file('sonarqube', 'skills', 'sonar-analyze', 'SKILL.md').asText()).toBe(
      '# Analyze 2.8.0\n',
    );
    expect(installedVersion()).toBe('2.8.0');
    expect(leftovers()).toEqual([]);
    expect(harness.stateJsonFile.asText()).not.toContain('agent-plugin');
  }, 30000);

  it('keeps an up-to-date installation without rewriting it', async () => {
    await harness.run('integrate cursor --non-interactive');
    const marker = local.file('sonarqube', MARKER).asText();
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('     SonarQube plugin already installed');
    expect(local.file('sonarqube', MARKER).asText()).toBe(marker);
  }, 30000);

  it('updates its own installation when a newer release is published', async () => {
    bundles.serve(
      cursorPluginBundle('2.8.0', [{ path: 'skills/retired/SKILL.md', content: 'old\n' }]),
    );
    await harness.run('integrate cursor --non-interactive');
    bundles.serve(cursorPluginBundle('2.9.0'));
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('SonarQube plugin updated to 2.9.0.');
    expect(installedVersion()).toBe('2.9.0');
    expect(local.exists('sonarqube', 'skills', 'retired', 'SKILL.md')).toBe(false);
    expect(leftovers()).toEqual([]);
  }, 30000);

  it('never downgrades its own installation', async () => {
    await harness.run('integrate cursor --non-interactive');
    bundles.serve(cursorPluginBundle('2.7.0'));
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.stdout).toContain('     SonarQube plugin already installed');
    expect(installedVersion()).toBe('2.8.0');
  }, 30000);

  it('keeps its installation when the update check fails', async () => {
    await harness.run('integrate cursor --non-interactive');
    bundles.serve(undefined);
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('     SonarQube plugin already installed');
    expect(result.stderr).not.toContain('could not be installed');
    expect(installedVersion()).toBe('2.8.0');
  }, 30000);

  it('does not update an installation whose files were edited', async () => {
    await harness.run('integrate cursor --non-interactive');
    local.writeFile('sonarqube/skills/sonar-analyze/SKILL.md', 'edited\n');
    bundles.serve(cursorPluginBundle('2.9.0'));
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.stdout).toContain('     SonarQube plugin already installed');
    expect(local.file('sonarqube', 'skills', 'sonar-analyze', 'SKILL.md').asText()).toBe(
      'edited\n',
    );
  }, 30000);

  it('leaves a local copy it did not install untouched and skips the download', async () => {
    local.writeFile('my-sonarqube/.cursor-plugin/plugin.json', '{"name":"sonarqube"}');
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('     SonarQube plugin already installed');
    expect(local.exists('sonarqube')).toBe(false);
    expect(bundles.requestCount()).toBe(0);
  }, 30000);

  it('does not duplicate a Cursor Marketplace installation', async () => {
    harness.userHome.writeFile(
      '.cursor/plugins/cache/cursor-public/sonarqube/abc123/.cursor-plugin/plugin.json',
      '{"name":"sonarqube"}',
    );
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.stdout).toContain('     SonarQube plugin already installed');
    expect(local.exists('sonarqube')).toBe(false);
    expect(bundles.requestCount()).toBe(0);
  }, 30000);

  it('rejects an unsafe bundle without writing anything', async () => {
    bundles.serve(
      cursorPluginBundle('2.8.0', [
        { path: 'skills/link', type: 'symlink', linkTarget: '../../../../.ssh' },
      ]),
    );
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('SonarQube plugin could not be installed');
    expect(result.stderr).toContain('not a file or directory');
    const notInstalled = result.stdout.slice(result.stdout.indexOf('Not installed'));
    expect(notInstalled).toContain('SonarQube plugin');
    expect(notInstalled).toContain('/add-plugin sonarqube');
    expect(local.exists('sonarqube')).toBe(false);
    expect(leftovers()).toEqual([]);
  }, 30000);

  it('falls back to manual instructions when the download fails', async () => {
    bundles.serve(undefined);
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Could not download the plugin bundle (HTTP 404).');
    expect(result.stdout).toContain(
      'Check your network access, then re-run: sonar integrate cursor',
    );
    expect(result.stdout).toContain('/add-plugin sonarqube');
  }, 30000);

  it.skipIf(IS_WINDOWS)(
    'never writes through a symbolic link at the plugin path',
    async () => {
      const elsewhere = harness.userHome.dir('elsewhere');
      elsewhere.writeFile('keep.txt', 'mine');
      local.writeFile('.keep', '');
      symlinkSync(elsewhere.path, join(local.path, 'sonarqube'));
      const result = await harness.run('integrate cursor --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('SonarQube plugin could not be installed');
      expect(readdirSync(elsewhere.path)).toEqual(['keep.txt']);
      expect(bundles.requestCount()).toBe(0);
    },
    30000,
  );

  it('removes its own installation through Customize after confirmation', async () => {
    await harness.run('integrate cursor --non-interactive');
    const session = harness.runInteractive('integrate cursor');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    await session.decline('SonarQube plugin (currently installed)  Keep?');
    await session.accept('Proceed with removal?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Removed');
    expect(local.exists('sonarqube')).toBe(false);
    expect(leftovers()).toEqual([]);
  }, 30000);

  it('keeps its installation when removal is declined', async () => {
    await harness.run('integrate cursor --non-interactive');
    const session = harness.runInteractive('integrate cursor');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    await session.decline('SonarQube plugin (currently installed)  Keep?');
    await session.decline('Proceed with removal?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(installedVersion()).toBe('2.8.0');
  }, 30000);

  it('explains in Customize that a Marketplace copy is managed by Cursor', async () => {
    harness.userHome.writeFile(
      '.cursor/plugins/cache/cursor-public/sonarqube/abc123/.cursor-plugin/plugin.json',
      '{"name":"sonarqube"}',
    );
    const session = harness.runInteractive('integrate cursor');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('installed from the Cursor Marketplace');
    expect(result.stdout).not.toContain('SonarQube plugin (currently installed)');
    expect(bundles.requestCount()).toBe(0);
  }, 30000);
});
