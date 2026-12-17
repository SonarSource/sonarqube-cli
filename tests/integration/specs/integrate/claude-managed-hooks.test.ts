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

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';

describe('Claude managed hook policy', () => {
  let harness: TestHarness;
  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.withExtraEnv({ __SQCLI_DEV_CLAUDE_MANAGED_SETTINGS_ROOT: harness.userHome.path });
    await harness.newFakeBinariesServer().start();
    const server = await harness.newFakeServer().withAuthToken('test-token').start();
    harness.withAuth(server.baseUrl(), 'test-token');
  });
  afterEach(async () => {
    await harness.dispose();
  });

  it.each([
    {
      settings: { allowManagedHooksOnly: true },
      state: 'on',
      blocked: true,
      key: 'allowManagedHooksOnly',
    },
    {
      settings: { disableAllHooks: true },
      state: 'not-found',
      blocked: true,
      key: 'disableAllHooks',
    },
    {
      settings: { allowManagedHooksOnly: 'true' },
      state: 'on',
      blocked: true,
      key: 'allowManagedHooksOnly',
    },
    {
      settings: {
        allowManagedHooksOnly: true,
        enabledPlugins: { 'sonarqube@claude-plugins-official': true },
      },
      state: 'on',
      blocked: false,
      key: '',
    },
    { settings: { allowManagedHooksOnly: false }, state: 'off', blocked: false, key: '' },
    { settings: {}, state: 'not-found', blocked: false, key: '' },
  ])(
    'reports $settings without changing installation or exits',
    async ({ settings, state, blocked, key }) => {
      harness.userHome.writeFile('managed-settings.json', JSON.stringify(settings));
      const install = await harness.run('integrate claude --non-interactive');
      expect(install.exitCode).toBe(0);
      expect(install.stdout).toContain('Setup complete!');
      expect(install.stdout + install.stderr).toContain(
        blocked ? `${key} to false` : 'Setup complete!',
      );
      if (!blocked)
        expect(install.stdout + install.stderr).not.toContain(
          'hooks are installed but will not run',
        );
      expect(harness.userHome.file('.claude/settings.json').asText()).toContain('sonar');
      harness.state().withRawState(harness.stateJsonFile.asText());
      const text = await harness.run('system status');
      expect(text.exitCode).toBe(0);
      expect(text.stdout).toContain(`Managed hooks only: ${state.replace('-', ' ')}`);
      expect(text.stdout).toContain(`Secrets Hook: ${blocked ? 'BLOCKED' : 'CONFIGURED'}`);
      expect(text.stdout.match(/BLOCKED/g) ?? []).toHaveLength(blocked ? 1 : 0);
      if (blocked) expect(text.stdout).toContain(`Ask your admin to set ${key} to false`);
      const json = await harness.run('system status --format json');
      expect(json.exitCode).toBe(0);
      const integration = JSON.parse(json.stdout).integrations.find(
        (i: { id: string }) => i.id === 'claude-code',
      );
      expect(integration.hooks.managedHooks).toMatchObject({
        settings: {
          allowManagedHooksOnly: {
            state,
            ...(state !== 'not-found'
              ? { source: harness.userHome.file('managed-settings.json').path }
              : {}),
          },
        },
        blocked,
      });
      expect(integration.hooks.valid).toBe(!blocked);
      if (blocked) {
        expect(JSON.parse(json.stdout).healthy).toBe(false);
        expect(
          JSON.parse(json.stdout).recommendations.some((r: string) =>
            r.includes(`Ask your admin to set ${key} to false`),
          ),
        ).toBe(true);
      }
    },
    { timeout: 30000 },
  );
  it(
    'keeps the not-configured line when policy details are present',
    async () => {
      harness.userHome.writeFile(
        'managed-settings.json',
        JSON.stringify({ allowManagedHooksOnly: true }),
      );
      const install = await harness.run('integrate claude --non-interactive');
      expect(install.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson();
      const integration = state.integrations.installed.find(
        (i: { integrationId: string }) => i.integrationId === 'claude-code',
      );
      integration.features = integration.features.filter(
        (f: { featureId: string }) => f.featureId === 'mcp-server',
      );
      harness.state().withRawState(JSON.stringify(state));
      const text = await harness.run('system status');
      expect(text.exitCode).toBe(0);
      expect(text.stdout).toContain('Secrets Hook: NOT CONFIGURED');
      expect(text.stdout).toContain('Managed hooks only: on');
      expect(text.stdout).not.toContain('BLOCKED');
      expect(text.stdout).not.toContain('Ask your admin to set allowManagedHooksOnly');
      const json = await harness.run('system status --format json');
      expect(json.exitCode).toBe(0);
      const hooks = JSON.parse(json.stdout).integrations.find(
        (i: { id: string }) => i.id === 'claude-code',
      ).hooks;
      expect(hooks.configured).toBe(false);
      expect(hooks.managedHooks.settings.allowManagedHooksOnly.state).toBe('on');
    },
    { timeout: 30000 },
  );

  it(
    'uses the last visible drop-in and preserves its source in status',
    async () => {
      harness.userHome.writeFile(
        'managed-settings.json',
        JSON.stringify({ allowManagedHooksOnly: true }),
      );
      harness.userHome.writeFile(
        'managed-settings.d/z.json',
        JSON.stringify({ allowManagedHooksOnly: 'false' }),
      );
      harness.userHome.writeFile(
        'managed-settings.d/a.json',
        JSON.stringify({ allowManagedHooksOnly: true }),
      );
      harness.userHome.writeFile(
        'managed-settings.d/.hidden.json',
        JSON.stringify({ disableAllHooks: true }),
      );
      harness.userHome.writeFile(
        'managed-settings.d/ignored.txt',
        JSON.stringify({ disableAllHooks: true }),
      );
      const install = await harness.run('integrate claude --non-interactive');
      expect(install.exitCode).toBe(0);
      expect(install.stdout + install.stderr).not.toContain('hooks are installed but will not run');
      harness.state().withRawState(harness.stateJsonFile.asText());
      const json = await harness.run('system status --format json');
      expect(json.exitCode).toBe(0);
      const policy = JSON.parse(json.stdout).integrations.find(
        (i: { id: string }) => i.id === 'claude-code',
      ).hooks.managedHooks;
      expect(policy).toMatchObject({
        blocked: false,
        settings: {
          allowManagedHooksOnly: {
            state: 'off',
            source: harness.userHome.file('managed-settings.d/z.json').path,
          },
          disableAllHooks: { state: 'not-found' },
        },
      });
    },
    { timeout: 30000 },
  );
});
