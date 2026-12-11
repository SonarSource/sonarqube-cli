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
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from 'bun:test';

import * as agentPlugin from '@/commands/integrate/_common/agent-plugin.ts';
import * as vortex from '@/commands/integrate/_common/vortex.ts';
import { integrateOpenCode } from '@/commands/integrate/opencode';
import * as openCodeVersion from '@/commands/integrate/opencode/version.ts';
import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import * as token from '@/core/auth/token.ts';
import { CommandAuthenticatedInvocationContext } from '@/core/commands/invocation-context.ts';
import * as registry from '@/core/framework/features';

import { FakeConsole } from '../../../../_common/fake-console.ts';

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

describe('integrateOpenCode', () => {
  let detectVersionSpy: Mock<typeof openCodeVersion.detectOpenCodeVersion>;
  let checkTokenStatusSpy: Mock<
    Extract<(typeof token)['checkTokenStatus'], (...args: never[]) => unknown>
  >;
  let ensureAgentPluginSpy: Mock<typeof agentPlugin.ensureAgentPlugin>;
  let installIntegrationSpy: Mock<
    Extract<(typeof registry)['installIntegration'], (...args: never[]) => unknown>
  >;
  let resolveVortexSetupSpy: Mock<
    Extract<(typeof vortex)['resolveVortexSetup'], (...args: never[]) => unknown>
  >;

  beforeEach(() => {
    detectVersionSpy = spyOn(openCodeVersion, 'detectOpenCodeVersion').mockResolvedValue('2.4.3');
    checkTokenStatusSpy = spyOn(token, 'checkTokenStatus').mockResolvedValue({ status: 'valid' });
    installIntegrationSpy = spyOn(registry, 'installIntegration').mockResolvedValue([]);
    ensureAgentPluginSpy = spyOn(agentPlugin, 'ensureAgentPlugin').mockResolvedValue(true);
    resolveVortexSetupSpy = spyOn(vortex, 'resolveVortexSetup').mockResolvedValue({
      disposition: { action: 'preserve' },
    });
  });

  afterEach(() => {
    detectVersionSpy.mockRestore();
    checkTokenStatusSpy.mockRestore();
    installIntegrationSpy.mockRestore();
    ensureAgentPluginSpy.mockRestore();
    resolveVortexSetupSpy.mockRestore();
  });

  it('aborts when token is invalid', async () => {
    checkTokenStatusSpy.mockResolvedValue({ status: 'invalid' });

    // eslint-disable-next-line @typescript-eslint/await-thenable
    await expect(integrateOpenCode({}, SERVER_CTX)).rejects.toThrow('Token is invalid.');
    expect(installIntegrationSpy).not.toHaveBeenCalled();
    expect(ensureAgentPluginSpy).not.toHaveBeenCalled();
  });

  it('aborts when server is unreachable', async () => {
    checkTokenStatusSpy.mockResolvedValue({ status: 'unreachable' });

    // eslint-disable-next-line @typescript-eslint/await-thenable
    await expect(integrateOpenCode({}, SERVER_CTX)).rejects.toThrow('Server is unreachable.');
    expect(installIntegrationSpy).not.toHaveBeenCalled();
    expect(ensureAgentPluginSpy).not.toHaveBeenCalled();
  });

  it('validates token against the auth server URL before installing', async () => {
    await integrateOpenCode({}, SERVER_CTX);

    expect(checkTokenStatusSpy).toHaveBeenCalledWith(SERVER_AUTH.serverUrl, SERVER_AUTH.token);
    expect(ensureAgentPluginSpy).not.toHaveBeenCalled();
  });

  it('installs through the declarative installer, always globally', async () => {
    await integrateOpenCode({}, SERVER_CTX);

    expect(installIntegrationSpy).toHaveBeenCalledTimes(1);
    expect(installIntegrationSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        integrationId: 'opencode',
        options: expect.objectContaining({ pluginInstallerAvailable: true }),
        auth: SERVER_AUTH,
        scope: 'global',
        targetRoot: homedir(),
        attrs: expect.objectContaining({
          openCodeConfigDir: join(homedir(), '.config', 'opencode'),
          openCodeMcpFile: join(homedir(), '.config', 'opencode', 'opencode.json'),
        }),
      }),
    );
  });
  // An undetermined version is unknown, so an installed plugin is preserved rather than dropped.
  it.each([
    ['1.19.6', false],
    [undefined, undefined],
  ])(
    'keeps manual plugin setup when the detected version is %s',
    async (version, pluginInstallerAvailable) => {
      detectVersionSpy.mockResolvedValue(version);
      await integrateOpenCode({}, SERVER_CTX);
      expect(installIntegrationSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({ pluginInstallerAvailable }),
        }),
      );
      expect(ensureAgentPluginSpy).not.toHaveBeenCalled();
      expect(
        fake.calls.some(
          (call) => call.method === 'note' && call.args[1] === 'Plugin setup remaining',
        ),
      ).toBe(true);
    },
  );
});
