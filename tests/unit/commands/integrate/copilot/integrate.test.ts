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

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from 'bun:test';

import * as agentPlugin from '@/commands/integrate/_common/agent-plugin.ts';
import * as vortex from '@/commands/integrate/_common/vortex.ts';
import { integrateCopilot } from '@/commands/integrate/copilot';
import { copilotConfigDir, copilotHookContext } from '@/commands/integrate/copilot/declaration.ts';
import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import * as token from '@/core/auth/token.ts';
import { CommandAuthenticatedInvocationContext } from '@/core/commands/invocation-context.ts';
import type { IntegrationContext } from '@/core/framework/features';
import * as registry from '@/core/framework/features';
import { getDefaultState } from '@/core/state/state.ts';
import { VortexEntitlementClient } from '@/core/vortex/entitlement.ts';

import { FakeConsole } from '../../../../_common/fake-console.ts';
import { restoreEnv } from '../../../../_common/isolated-cli-env.ts';

const SERVER_AUTH = new ResolvedAuth({
  token: 'test-token',
  serverUrl: 'https://sonar.example.com',
  connectionType: 'on-premise',
  source: 'state' as const,
});

let SERVER_CTX: CommandAuthenticatedInvocationContext;

let fake: FakeConsole;

beforeEach(() => {
  fake = new FakeConsole();
  SERVER_CTX = new CommandAuthenticatedInvocationContext(SERVER_AUTH, fake);
});

describe('integrateCopilot', () => {
  let checkTokenStatusSpy: Mock<
    Extract<(typeof token)['checkTokenStatus'], (...args: never[]) => unknown>
  >;
  let ensureAgentPluginSpy: Mock<typeof agentPlugin.ensureAgentPlugin>;
  let installIntegrationSpy: Mock<
    Extract<(typeof registry)['installIntegration'], (...args: never[]) => unknown>
  >;
  let hasVortexEntitlementSpy: Mock<
    Extract<
      (typeof VortexEntitlementClient.prototype)['hasVortexEntitlement'],
      (...args: never[]) => unknown
    >
  >;
  let resolveVortexSetupSpy: Mock<
    Extract<(typeof vortex)['resolveVortexSetup'], (...args: never[]) => unknown>
  >;

  beforeEach(() => {
    checkTokenStatusSpy = spyOn(token, 'checkTokenStatus').mockResolvedValue({ status: 'valid' });
    installIntegrationSpy = spyOn(registry, 'installIntegration').mockResolvedValue([]);
    ensureAgentPluginSpy = spyOn(agentPlugin, 'ensureAgentPlugin').mockResolvedValue(true);
    hasVortexEntitlementSpy = spyOn(
      VortexEntitlementClient.prototype,
      'hasVortexEntitlement',
    ).mockResolvedValue({ status: 'not_entitled' });
    resolveVortexSetupSpy = spyOn(vortex, 'resolveVortexSetup').mockResolvedValue({
      disposition: { action: 'preserve' },
    });
  });

  afterEach(() => {
    checkTokenStatusSpy.mockRestore();
    installIntegrationSpy.mockRestore();
    ensureAgentPluginSpy.mockRestore();
    hasVortexEntitlementSpy.mockRestore();
    resolveVortexSetupSpy.mockRestore();
  });

  it('aborts when token is invalid', async () => {
    checkTokenStatusSpy.mockResolvedValue({ status: 'invalid' });

    // eslint-disable-next-line @typescript-eslint/await-thenable
    await expect(integrateCopilot({}, SERVER_CTX)).rejects.toThrow('Token is invalid.');
    expect(installIntegrationSpy).not.toHaveBeenCalled();
    expect(ensureAgentPluginSpy).not.toHaveBeenCalled();
  });

  it('aborts when server is unreachable', async () => {
    checkTokenStatusSpy.mockResolvedValue({ status: 'unreachable' });

    // eslint-disable-next-line @typescript-eslint/await-thenable
    await expect(integrateCopilot({}, SERVER_CTX)).rejects.toThrow('Server is unreachable.');
    expect(installIntegrationSpy).not.toHaveBeenCalled();
    expect(ensureAgentPluginSpy).not.toHaveBeenCalled();
  });

  it('validates token against the auth server URL before installing', async () => {
    await integrateCopilot({}, SERVER_CTX);

    expect(checkTokenStatusSpy).toHaveBeenCalledWith(SERVER_AUTH.serverUrl, SERVER_AUTH.token);
    expect(ensureAgentPluginSpy).not.toHaveBeenCalled();
  });

  it('records resolved copilotConfigDir in integration attrs', async () => {
    await integrateCopilot({}, SERVER_CTX);

    expect(installIntegrationSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationId: 'copilot-cli',
        attrs: expect.objectContaining({
          copilotConfigDir: join(homedir(), '.copilot'),
        }),
      }),
    );
  });

  it('keeps project-scope copilot paths unchanged even when COPILOT_HOME is set', () => {
    const previous = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = '/custom/copilot';
    try {
      const context: IntegrationContext = {
        state: getDefaultState('test'),
        targetRoot: '/tmp/project',
        scope: 'project',
        executionMode: 'install',
        console: fake,
        resolvedDependencies: new Map(),
      };
      expect(copilotConfigDir(context)).toBe(join('/tmp/project', '.copilot'));
      expect(copilotHookContext(context)).toBe(context);
    } finally {
      restoreEnv('COPILOT_HOME', previous);
    }
  });

  it('preserves recorded copilot paths on update from attrs or recorded resources', () => {
    const home = resolve('/Users/me');
    const recordedDir = resolve('/recorded/copilot');
    const fromMcp = resolve('/from-mcp');
    const fromHooks = resolve('/from-hooks');
    const fromInstructions = resolve('/from-instructions');
    const meta = { updatedByCliVersion: '1.15.0', updatedAt: '2026-01-01T00:00:00.000Z' };
    const base: IntegrationContext = {
      state: getDefaultState('test'),
      targetRoot: home,
      scope: 'global',
      executionMode: 'update',
      console: fake,
      resolvedDependencies: new Map(),
    };
    expect(copilotConfigDir({ ...base, attrs: { copilotConfigDir: recordedDir } })).toBe(
      recordedDir,
    );
    expect(
      copilotConfigDir({
        ...base,
        recordedResources: [
          {
            id: 'mcp-config',
            resourceType: 'json-patch',
            path: join(fromMcp, 'mcp-config.json'),
            ...meta,
          },
        ],
      }),
    ).toBe(fromMcp);
    expect(
      copilotConfigDir({
        ...base,
        recordedResources: [
          {
            id: 'copilot-hooks-config',
            resourceType: 'json-patch',
            path: join(fromHooks, 'hooks', 'hooks.json'),
            ...meta,
          },
        ],
      }),
    ).toBe(fromHooks);
    expect(
      copilotConfigDir({
        ...base,
        recordedResources: [
          {
            id: 'prompt-secrets-instructions-file',
            resourceType: 'text-snippet',
            path: join(fromInstructions, 'instructions', 'sonarqube.instructions.md'),
            ...meta,
          },
        ],
      }),
    ).toBe(fromInstructions);
    expect(copilotConfigDir(base)).toBe(join(home, '.copilot'));
    expect(copilotHookContext({ ...base, attrs: { copilotConfigDir: recordedDir } })).toMatchObject(
      { hookConfigRoot: recordedDir },
    );
  });
});
