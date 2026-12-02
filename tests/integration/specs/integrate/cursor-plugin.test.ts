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

// Installing from the pinned bundle is covered by unit tests until a version is pinned; these
// cases cover what the compiled CLI does without one.

import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { treeDigest } from '@/core/host/install/agent-plugins.ts';

import { DEFAULT_CURSOR_MARKETPLACE_PLUGIN, TestHarness } from '../../harness';
import { chooseCustomize } from './integrate-test-helpers.ts';

describe('Cursor plugin installation', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.withCursorMarketplacePlugin();
    harness.state().withSecretsBinaryInstalled();
    const server = await harness.newFakeServer().withAuthToken('tok').start();
    harness.withAuth(server.baseUrl(), 'tok');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  function withoutMarketplaceCopy(): void {
    rmSync(join(harness.userHome.path, DEFAULT_CURSOR_MARKETPLACE_PLUGIN), {
      recursive: true,
      force: true,
    });
  }

  /** A copy the CLI installed earlier, with a marker matching its files. */
  function withCliCopy(): void {
    withoutMarketplaceCopy();
    const plugin = harness.userHome.dir('.cursor', 'plugins', 'local', 'sonarqube');
    plugin.writeFile('.cursor-plugin/plugin.json', '{"name":"sonarqube"}');
    plugin.writeFile('skills/sonar-analyze/SKILL.md', '# Analyze\n');
    plugin.writeFile(
      '.sonarqube-cli-install.json',
      JSON.stringify({
        version: '2.8.0.42',
        digest: treeDigest(plugin.path, '.sonarqube-cli-install.json'),
      }),
    );
  }

  it('leaves a Cursor Marketplace copy alone', async () => {
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      'SonarQube plugin already installed in Cursor from another source',
    );
    expect(harness.userHome.exists('.cursor', 'plugins', 'local', 'sonarqube')).toBe(false);
    expect(harness.userHome.exists('.sonar', 'sonarqube-cli', 'agent-plugins')).toBe(false);
  }, 30000);

  it('reports that this CLI build pins no plugin and writes nothing', async () => {
    withoutMarketplaceCopy();
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      'SonarQube plugin could not be installed: This build of the SonarQube CLI has no SonarQube plugin pinned.',
    );
    const notInstalled = result.stdout.slice(result.stdout.indexOf('Not installed'));
    expect(notInstalled).toContain('SonarQube plugin');
    expect(notInstalled).toContain('/add-plugin sonarqube');
    expect(harness.userHome.exists('.cursor', 'plugins', 'local', 'sonarqube')).toBe(false);
  }, 30000);

  it('explains in Customize that a Marketplace copy is managed by Cursor', async () => {
    const session = harness.runInteractive('integrate cursor');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('installed from the Cursor Marketplace');
    expect(result.stdout).not.toContain('SonarQube plugin (currently installed)');
  }, 30000);

  it('removes the CLI-installed copy through Customize after confirmation', async () => {
    withCliCopy();
    const session = harness.runInteractive('integrate cursor');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    await session.decline('SonarQube plugin (currently installed)  Keep?');
    await session.accept('Proceed with removal?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Removed');
    expect(harness.userHome.exists('.cursor', 'plugins', 'local', 'sonarqube')).toBe(false);
  }, 30000);

  it('keeps the CLI-installed copy when removal is declined', async () => {
    withCliCopy();
    const session = harness.runInteractive('integrate cursor');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    await session.decline('SonarQube plugin (currently installed)  Keep?');
    await session.decline('Proceed with removal?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(
      harness.userHome.exists(
        '.cursor',
        'plugins',
        'local',
        'sonarqube',
        'skills',
        'sonar-analyze',
        'SKILL.md',
      ),
    ).toBe(true);
  }, 30000);
});
