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

// Integration tests for `sonar system status`

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { CLAUDE_VORTEX_FEATURE_ID } from '@/commands/integrate/_common/vortex.ts';
import {
  formatAntigravityHookCommand,
  hookScriptName,
} from '@/commands/integrate/antigravity/hooks.ts';
import { claudeIntegration } from '@/commands/integrate/claude/declaration.ts';
import { ANTIGRAVITY_PROJECT_SONAR_HOOKS_DIR_FROM_AGENTS } from '@/core/config-constants.ts';
import { SECRETS_SPEC } from '@/core/host/install/secrets.ts';

import { version as CLI_VERSION } from '../../../../package.json';
import { IS_WINDOWS, normalizePath, TestHarness } from '../../harness';

function baseState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: '1.0',
    auth: { isAuthenticated: false, connections: [] },
    agents: {
      'claude-code': { configured: false, hooks: { installed: [] }, skills: { installed: [] } },
    },
    config: { cliVersion: CLI_VERSION },
    dependencies: { installed: [] },
    telemetry: { enabled: false, firstUseDate: '', events: [] },
    agentExtensions: [],
    integrations: { installed: [] },
    ...overrides,
  };
}

function makeInstallEntry(
  id: string,
  integrationId: string,
  featureId: string,
  targetRoot: string,
  resources: Record<string, unknown>[] = [],
): Record<string, unknown> {
  return {
    id,
    integrationId,
    installedByCliVersion: '0.14.0',
    installedAt: new Date().toISOString(),
    updatedByCliVersion: '0.14.0',
    updatedAt: new Date().toISOString(),
    features: [
      {
        featureId,
        scope: 'global',
        targetRoot,
        installedByCliVersion: '0.14.0',
        installedAt: new Date().toISOString(),
        updatedByCliVersion: '0.14.0',
        updatedAt: new Date().toISOString(),
        dependencies: [],
        operations: [],
        resources,
      },
    ],
  };
}

function makeResource(id: string, resourceType: string, path: string): Record<string, unknown> {
  return {
    id,
    resourceType,
    path,
    updatedByCliVersion: '0.14.0',
    updatedAt: new Date().toISOString(),
  };
}

const VALID_MCP_CONFIG = JSON.stringify({
  mcpServers: { sonarqube: { command: 'sonar', args: ['run', 'mcp'] } },
});

const VALID_TOML_MCP_CONFIG = `[mcp_servers.sonarqube]\ncommand = "sonar"\nargs = ["run", "mcp"]\n`;

function codexMcpState(targetRoot: string): Record<string, unknown> {
  return baseState({
    integrations: {
      installed: [
        makeInstallEntry('test-id', 'codex', 'mcp-server', targetRoot, [
          makeResource('mcp-config', 'toml-patch', join(targetRoot, '.codex', 'config.toml')),
        ]),
      ],
    },
  });
}

function openCodeMcpState(targetRoot: string): Record<string, unknown> {
  return baseState({
    integrations: {
      installed: [
        makeInstallEntry('test-id', 'opencode', 'mcp-server', targetRoot, [
          makeResource(
            'mcp-config',
            'json-patch',
            join(targetRoot, '.config', 'opencode', 'opencode.json'),
          ),
        ]),
      ],
    },
  });
}

function grokBuildMcpState(targetRoot: string): Record<string, unknown> {
  return baseState({
    integrations: {
      installed: [
        makeInstallEntry('test-id', 'cursor', 'mcp-server', targetRoot, [
          makeResource('mcp-config', 'json-patch', join(targetRoot, '.cursor', 'mcp.json')),
        ]),
      ],
    },
  });
}

function devinMcpState(targetRoot: string): Record<string, unknown> {
  return baseState({
    integrations: {
      installed: [
        makeInstallEntry('test-id', 'devin', 'mcp-server', targetRoot, [
          makeResource(
            'mcp-config',
            'json-patch',
            join(targetRoot, '.config', 'devin', 'mcp_config.json'),
          ),
        ]),
      ],
    },
  });
}

function mcpStateWithFeature(targetRoot: string, mcpConfigPath: string): Record<string, unknown> {
  return baseState({
    integrations: {
      installed: [
        makeInstallEntry('test-id', 'claude-code', 'mcp-server', targetRoot, [
          makeResource('mcp-config', 'whole-file', mcpConfigPath),
        ]),
      ],
    },
  });
}

function mcpClaudeIntegrationState(targetRoot: string): Record<string, unknown> {
  return baseState({
    integrations: {
      installed: [
        makeInstallEntry('test-id', 'claude-code', 'mcp-server', targetRoot, [
          makeResource('mcp-config', 'json-patch', join(targetRoot, '.claude.json')),
        ]),
      ],
    },
  });
}

function legacyAgentState(): Record<string, unknown> {
  return baseState({
    agents: {
      'claude-code': { configured: true, hooks: { installed: [] }, skills: { installed: [] } },
    },
  });
}

function antigravityStatusState(
  targetRoot: string,
  userHome: string,
  scope: 'project' | 'global' = 'project',
  secretsFeatureId = 'secrets-detection',
): Record<string, unknown> {
  const mcpConfigPath = join(userHome, '.gemini', 'config', 'mcp_config.json');
  const featureTemplate = {
    scope,
    targetRoot,
    installedByCliVersion: '0.14.0',
    installedAt: new Date().toISOString(),
    updatedByCliVersion: '0.14.0',
    updatedAt: new Date().toISOString(),
    dependencies: [],
    operations: [],
    resources: [],
  };

  return baseState({
    integrations: {
      installed: [
        {
          id: 'antigravity-test',
          integrationId: 'antigravity',
          installedByCliVersion: '0.14.0',
          installedAt: new Date().toISOString(),
          updatedByCliVersion: '0.14.0',
          updatedAt: new Date().toISOString(),
          features: [
            { ...featureTemplate, featureId: secretsFeatureId },
            {
              ...featureTemplate,
              featureId: 'mcp-server',
              resources: [makeResource('mcp-config', 'json-patch', mcpConfigPath)],
            },
          ],
        },
      ],
    },
  });
}

describe('system status', () => {
  let harness: TestHarness;
  let binariesServer: { setStableVersion(version: string): void };

  beforeEach(async () => {
    harness = await TestHarness.create();
    binariesServer = await harness.newFakeBinariesServer().withStableVersion(CLI_VERSION).start();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'exits 0 and shows CLI version',
    async () => {
      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`v${CLI_VERSION}`);
    },
    { timeout: 15000 },
  );

  it(
    'shows not authenticated when no connection exists',
    async () => {
      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Not Set');
    },
    { timeout: 15000 },
  );

  it(
    'shows authenticated with server URL for SQS connection',
    async () => {
      const server = await harness.newFakeServer().start();
      harness.state().withAuth(server.baseUrl(), 'my-token');

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('AUTHENTICATION');
      expect(result.stdout).toContain(server.baseUrl());
      expect(result.stdout).toContain('Token:   Active');
    },
    { timeout: 15000 },
  );

  it(
    'shows authenticated with server URL and org for SQC connection',
    async () => {
      // Use server.baseUrl() so checkTokenStatus hits the fake server, not real sonarcloud.io
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      harness.state().withAuth(server.baseUrl(), 'my-token', 'my-org');

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('AUTHENTICATION');
      expect(result.stdout).toContain(server.baseUrl());
      expect(result.stdout).toContain('my-org');
      expect(result.stdout).toContain('Token:   Active');
    },
    { timeout: 15000 },
  );

  it(
    'shows invalid token in text and JSON output and recommends reauthentication',
    async () => {
      // withAuthToken('valid-token') but auth uses 'bad-token' → validate returns false
      const server = await harness.newFakeServer().withAuthToken('valid-token').start();
      harness.state().withAuth(server.baseUrl(), 'bad-token');

      const textResult = await harness.run('system status');
      expect(textResult.exitCode).toBe(0);
      expect(textResult.stdout).toContain('Token:   Invalid');
      expect(textResult.stderr).toContain('Issues found');
      expect(textResult.stdout).toContain('RECOMMENDATIONS');
      expect(textResult.stdout).toContain('reauthenticate');

      const jsonResult = await harness.run('system status --format json');
      expect(jsonResult.exitCode).toBe(0);
      const json = JSON.parse(jsonResult.stdout) as { auth: { token: string } };
      expect(json.auth.token).toBe('invalid');
    },
    { timeout: 15000 },
  );

  it(
    'shows set_unverified token in text and JSON output when server is unreachable',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      const serverUrl = server.baseUrl();
      await server.stop();
      harness.state().withAuth(serverUrl, 'my-token');

      const textResult = await harness.run('system status');
      expect(textResult.exitCode).toBe(0);
      expect(textResult.stdout).toContain('Token:   Set, Unverified');

      const jsonResult = await harness.run('system status --format json');
      expect(jsonResult.exitCode).toBe(0);
      const json = JSON.parse(jsonResult.stdout) as { auth: { token: string } };
      expect(json.auth.token).toBe('set_unverified');
    },
    { timeout: 15000 },
  );

  it(
    'shows installed binary when sonar-secrets is present',
    async () => {
      harness.state().withSecretsBinaryInstalled();

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Secrets Detection');
      expect(result.stdout).toContain('BINARIES');
    },
    { timeout: 15000 },
  );

  it(
    'outputs valid JSON with --format json when not authenticated',
    async () => {
      const result = await harness.run('system status --format json');

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout) as {
        version: string;
        auth: { status: string };
        binaries: unknown[];
        integrations: unknown[];
      };
      expect(json.version).toBe(CLI_VERSION);
      expect(json.auth.status).toBe('unauthenticated');
      expect(json.binaries).toEqual([]);
      expect(json.integrations).toEqual([]);
    },
    { timeout: 15000 },
  );

  it('rejects the removed JSON option', async () => {
    const result = await harness.run('system status --json');

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("unknown option '--json'");
  });

  it(
    'outputs JSON without warnings',
    async () => {
      const result = await harness.run('system status --format json');

      expect(result.exitCode).toBe(0);
      expect(result.stderr).not.toContain('deprecated');
    },
    { timeout: 15000 },
  );

  it(
    'exits with code 1 for an invalid --format value',
    async () => {
      const result = await harness.run('system status --format xml');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain(
        "option '--format <format>' argument 'xml' is invalid",
      );
    },
    { timeout: 15000 },
  );

  it(
    'outputs valid JSON with server, org and token status when authenticated',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      harness.state().withAuth(server.baseUrl(), 'my-token', 'my-org');

      const result = await harness.run('system status --format json');

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout) as {
        version: string;
        auth: { status: string; server: string; org: string; token: string };
        binaries: unknown[];
        integrations: unknown[];
      };
      expect(json.auth.status).toBe('authenticated');
      expect(json.auth.server).toBe(server.baseUrl());
      expect(json.auth.org).toBe('my-org');
      expect(json.auth.token).toBe('active');
    },
    { timeout: 15000 },
  );

  it(
    'shows legacy claude-code agent as Claude Code in text and JSON output',
    async () => {
      harness.state().withRawState(JSON.stringify(legacyAgentState()));

      const textResult = await harness.run('system status');
      expect(textResult.exitCode).toBe(0);
      expect(textResult.stdout).toContain('Claude Code');
      expect(textResult.stdout).toContain('INTEGRATIONS');

      const jsonResult = await harness.run('system status --format json');
      expect(jsonResult.exitCode).toBe(0);
      const json = JSON.parse(jsonResult.stdout) as {
        integrations: Array<{ id: string; name: string; path?: string }>;
      };
      expect(json.integrations).toHaveLength(1);
      expect(json.integrations[0].path).toBeUndefined();
    },
    { timeout: 15000 },
  );

  it(
    'returns no legacy integrations for legacy state without agents',
    async () => {
      const state = baseState();
      delete state.agents;
      harness.state().withRawState(JSON.stringify(state));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('AUTHENTICATION');
      expect(result.stdout).toContain('NETWORK');

      const jsonResult = await harness.run('system status --format json');
      expect(jsonResult.exitCode).toBe(0);
      const json = JSON.parse(jsonResult.stdout) as { integrations: unknown[] };
      expect(json.integrations).toEqual([]);
    },
    { timeout: 15000 },
  );

  it(
    'outputs binary info in JSON when sonar-secrets is installed',
    async () => {
      harness.state().withSecretsBinaryInstalled();

      const result = await harness.run('system status --format json');

      expect(result.exitCode).toBe(0);

      const json = JSON.parse(result.stdout) as {
        binaries: Array<{ name: string; version: string; path: string; updateAvailable: boolean }>;
      };
      expect(json.binaries).toHaveLength(1);
      expect(json.binaries[0].name).toBe('Secrets Detection');
      expect(json.binaries[0].version).toBeTruthy();
      expect(json.binaries[0].path).toBeTruthy();
      expect(json.binaries[0].path).toContain('~');
    },
    { timeout: 15000 },
  );

  it(
    'shows binary update available when installed version differs from bundled',
    async () => {
      harness.state().withRawState(
        JSON.stringify({
          version: '1.0',
          auth: { isAuthenticated: false, connections: [] },
          agents: {
            'claude-code': {
              configured: false,
              hooks: { installed: [] },
              skills: { installed: [] },
            },
          },
          config: { cliVersion: CLI_VERSION },
          dependencies: {
            installed: [
              {
                id: SECRETS_SPEC.name,
                version: '1.0.0',
                path: '/fake/path/sonar-secrets',
                updatedAt: new Date().toISOString(),
                updatedByCliVersion: '0.14.0',
              },
            ],
          },
          telemetry: { enabled: false, firstUseDate: '', events: [] },
          agentExtensions: [],
          integrations: { installed: [] },
        }),
      );

      const result = await harness.run('system status --format json');

      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout) as {
        binaries: Array<{ name: string; updateAvailable: boolean }>;
      };
      expect(json.binaries[0].updateAvailable).toBe(true);
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP configured when valid claude.json exists',
    async () => {
      harness.userHome.writeFile('.claude.json', VALID_MCP_CONFIG);
      harness
        .state()
        .withRawState(JSON.stringify(mcpClaudeIntegrationState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('CONFIGURED');
    },
    { timeout: 15000 },
  );

  it(
    'recommends container networking for a configured MCP server with a loopback connection',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      harness.state().withAuth(server.baseUrl(), 'my-token');
      harness.userHome.writeFile('.claude.json', VALID_MCP_CONFIG);
      harness.state().withRawState(
        JSON.stringify({
          ...mcpClaudeIntegrationState(harness.userHome.path),
          auth: harness.state().build().auth,
        }),
      );

      const result = await harness.run('system status --format json');

      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout) as { recommendations: string[] };
      expect(json.recommendations.some((item) => item.includes('mcp.container.serverUrl'))).toBe(
        true,
      );
    },
    { timeout: 15000 },
  );

  it(
    'shows INVALID CONFIG status and recommends re-integration when claude.json has malformed sonarqube entry',
    async () => {
      harness.userHome.writeFile(
        '.claude.json',
        JSON.stringify({ mcpServers: { sonarqube: 'not-an-object' } }),
      );
      harness
        .state()
        .withRawState(JSON.stringify(mcpClaudeIntegrationState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('CONFIGURED / INVALID CONFIG');
      expect(result.stdout).toContain('RECOMMENDATIONS');
      expect(result.stdout).toContain('sonar integrate claude');
    },
    { timeout: 15000 },
  );

  it(
    'shows recommendations when not authenticated',
    async () => {
      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('RECOMMENDATIONS');
      expect(result.stdout).toContain('sonar auth login');
    },
    { timeout: 15000 },
  );

  it(
    'includes recommendations in JSON output',
    async () => {
      const result = await harness.run('system status --format json');

      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout) as { recommendations: string[] };
      expect(json.recommendations.length).toBeGreaterThan(0);
      expect(json.recommendations[0]).toContain('sonar auth login');
    },
    { timeout: 15000 },
  );

  it(
    'shows healthy system check when authenticated and no issues',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      harness.state().withAuth(server.baseUrl(), 'my-token');

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Token:   Active');
      expect(result.stderr).not.toContain('Issues found');
    },
    { timeout: 15000 },
  );

  it.each([
    'absent',
    'unrelated',
    'sonar',
    'sonar-unix',
    'sonar-windows',
    'sonar-quoted',
    'invalid',
  ])(
    'shows recorded Codex path with isolated managed configuration: %s',
    async (kind) => {
      const managedPath = join(harness.userHome.path, 'requirements.toml');
      harness.withExtraEnv({ __SQCLI_DEV_CODEX_REQUIREMENTS_PATH: managedPath });
      if (kind !== 'absent') {
        const sonarCommands: Record<string, string> = {
          sonar: 'sonar hook agent-session-start --agent codex',
          'sonar-unix': '/usr/local/bin/sonar hook agent-session-start --agent codex',
          'sonar-windows': String.raw`C:\Sonar\sonar.exe hook codex-prompt-submit`,
          'sonar-quoted': String.raw`"C:\Program Files\Sonar\sonar.exe" hook codex-post-tool-use`,
        };
        const command = sonarCommands[kind] ?? 'another-tool';
        harness.userHome.writeFile(
          'requirements.toml',
          kind === 'invalid'
            ? 'invalid [toml'
            : `[[hooks.SessionStart]]
[[hooks.SessionStart.hooks]]
type = "command"
command = ${JSON.stringify(command)}
[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = "another-tool stop"
`,
        );
      }
      harness.state().withRawState(
        JSON.stringify(
          baseState({
            integrations: {
              installed: [
                makeInstallEntry('test-id', 'codex', 'sonar-secrets-hooks', harness.userHome.path, [
                  makeResource(
                    'codex-hooks-secrets-hook',
                    'json-patch',
                    join(harness.userHome.path, '.codex', 'hooks.json'),
                  ),
                ]),
              ],
            },
          }),
        ),
      );

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Codex: INSTALLED');
      expect(result.stdout).not.toContain(
        'Status does not verify hook delivery to the current session.',
      );
      expect(normalizePath(result.stdout)).toContain('Codex: INSTALLED (~/.codex/hooks.json)');
      if (kind.startsWith('sonar')) {
        expect(result.stdout).toContain(`Managed SonarQube hooks (${managedPath}): SessionStart`);
        expect(result.stdout).not.toContain('SessionStart, Stop');
      } else {
        expect(result.stdout).not.toContain('Managed SonarQube hooks');
      }
    },
    { timeout: 15000 },
  );

  it('skips runtime checks for configured MCP without authentication', async () => {
    const mcpConfigPath = join(harness.userHome.path, '.claude.json');
    harness
      .state()
      .withRawState(JSON.stringify(mcpStateWithFeature(harness.userHome.path, mcpConfigPath)));
    harness.userHome.writeFile('.claude.json', VALID_MCP_CONFIG);
    const result = await harness.run('system status --format json', {
      extraEnv: { SONARQUBE_CLI_MCP_WSL: 'invalid' },
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).mcp).toMatchObject({
      connectionMode: null,
      fallbackReason: null,
      startupError: "Not authenticated. Run 'sonar auth login' to authenticate.",
      containerRuntime: null,
    });
  });

  it.skipIf(IS_WINDOWS)(
    'reports a ready Docker runtime for configured MCP',
    async () => {
      const mcpConfigPath = join(harness.userHome.path, '.claude.json');
      harness.state().withDockerMock(false);
      harness
        .state()
        .withRawState(JSON.stringify(mcpStateWithFeature(harness.userHome.path, mcpConfigPath)));
      harness.userHome.writeFile('.claude.json', VALID_MCP_CONFIG);
      const server = await harness.newFakeServer().withAuthToken('test-token').start();
      harness.withExtraEnv({
        SONARQUBE_CLI_SERVER: server.baseUrl(),
        SONARQUBE_CLI_TOKEN: 'test-token',
      });

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('CONFIGURED');
      expect(result.stdout).toContain('Runtime: READY (docker)');
    },
    { timeout: 15000 },
  );

  it.skipIf(IS_WINDOWS)(
    'reports a Docker runtime that is not ready and a remedy',
    async () => {
      const mcpConfigPath = join(harness.userHome.path, '.claude.json');
      harness.state().withDockerMock(false, 1);
      harness
        .state()
        .withRawState(JSON.stringify(mcpStateWithFeature(harness.userHome.path, mcpConfigPath)));
      harness.userHome.writeFile('.claude.json', VALID_MCP_CONFIG);
      const server = await harness.newFakeServer().withAuthToken('test-token').start();
      harness.withExtraEnv({
        SONARQUBE_CLI_SERVER: server.baseUrl(),
        SONARQUBE_CLI_TOKEN: 'test-token',
      });

      const result = await harness.run('system status', {
        extraEnv: { PATH: harness.cwd.path },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('CONFIGURED');
      expect(result.stdout).toContain('MCP Runtime: NOT READY (docker)');
      expect(result.stdout).toContain('docker is not ready. Start or repair it.');
    },
    { timeout: 15000 },
  );

  it.skipIf(IS_WINDOWS)(
    'reports a container runtime that was not found for configured MCP in JSON',
    async () => {
      const mcpConfigPath = join(harness.userHome.path, '.claude.json');
      harness
        .state()
        .withRawState(JSON.stringify(mcpStateWithFeature(harness.userHome.path, mcpConfigPath)));
      harness.userHome.writeFile('.claude.json', VALID_MCP_CONFIG);
      const server = await harness.newFakeServer().withAuthToken('test-token').start();
      harness.withExtraEnv({
        SONARQUBE_CLI_SERVER: server.baseUrl(),
        SONARQUBE_CLI_TOKEN: 'test-token',
      });

      const result = await harness.run('system status --format json', {
        extraEnv: { PATH: harness.cwd.path },
      });

      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout) as {
        mcpRuntime: { status: string };
        healthy: boolean;
        recommendations: string[];
      };
      expect(json.mcpRuntime.status).toBe('not_found');
      expect(json.healthy).toBe(false);
      expect(json.recommendations).toContain(
        'SonarQube MCP Server needs Docker, Podman, or nerdctl. Install and start one to use the MCP server.',
      );
    },
    { timeout: 15000 },
  );

  it.skipIf(!IS_WINDOWS)(
    'reports an invalid WSL mode without aborting status',
    async () => {
      const mcpConfigPath = join(harness.userHome.path, '.claude.json');
      harness
        .state()
        .withRawState(JSON.stringify(mcpStateWithFeature(harness.userHome.path, mcpConfigPath)));
      harness.userHome.writeFile('.claude.json', VALID_MCP_CONFIG);
      const server = await harness.newFakeServer().withAuthToken('test-token').start();
      harness.withExtraEnv({
        SONARQUBE_CLI_SERVER: server.baseUrl(),
        SONARQUBE_CLI_TOKEN: 'test-token',
      });

      const result = await harness.run('system status --format json', {
        extraEnv: { SONARQUBE_CLI_MCP_WSL: 'invalid' },
      });

      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout) as {
        mcpRuntime: null;
        healthy: boolean;
        recommendations: string[];
      };
      expect(json.mcpRuntime).toBeNull();
      expect(json.healthy).toBe(false);
      expect(json.recommendations).toContain(
        'SONARQUBE_CLI_MCP_WSL must be auto, always, or never.',
      );
    },
    { timeout: 15000 },
  );

  it(
    'shows CLI update recommendation when newer version is available',
    async () => {
      const newerVersion = '99.0.0';
      const sqServer = await harness.newFakeServer().withAuthToken('my-token').start();
      binariesServer.setStableVersion(newerVersion);
      harness.state().withAuth(sqServer.baseUrl(), 'my-token', 'my-org');

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('RECOMMENDATIONS');
      expect(result.stdout).toContain(
        'Update it through your organization, package manager, or the method used to install it.',
      );
      expect(result.stdout).not.toContain("Run 'sonar update'");
      expect(result.stdout).toContain(newerVersion);
    },
    { timeout: 15000 },
  );

  it(
    'recommends sonar update when the CLI runs from the installer path',
    async () => {
      const newerVersion = '99.0.0';
      const sqServer = await harness.newFakeServer().withAuthToken('my-token').start();
      binariesServer.setStableVersion(newerVersion);
      harness.state().withAuth(sqServer.baseUrl(), 'my-token', 'my-org');

      const result = await harness.run('system status', {
        binaryPath: harness.installerManagedBinaryPath(),
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`Run 'sonar update' to update to v${newerVersion}`);
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP invalid config when claude.json sonarqube entry has wrong command type',
    async () => {
      harness.userHome.writeFile(
        '.claude.json',
        JSON.stringify({ mcpServers: { sonarqube: { command: 123, args: [] } } }),
      );
      harness
        .state()
        .withRawState(JSON.stringify(mcpClaudeIntegrationState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('CONFIGURED / INVALID CONFIG');
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP invalid config when claude.json is not valid JSON',
    async () => {
      harness.userHome.writeFile('.claude.json', '{not: valid json!!!');
      harness
        .state()
        .withRawState(JSON.stringify(mcpClaudeIntegrationState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('CONFIGURED / INVALID CONFIG');
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP not configured when feature is registered but config file is absent',
    async () => {
      const missingPath = join(harness.userHome.path, '.claude.json');
      harness
        .state()
        .withRawState(JSON.stringify(mcpStateWithFeature(harness.userHome.path, missingPath)));
      // intentionally do NOT write the config file

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('NOT CONFIGURED');
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP configured when valid Codex TOML config exists',
    async () => {
      harness.userHome.writeFile(join('.codex', 'config.toml'), VALID_TOML_MCP_CONFIG);
      harness.state().withRawState(JSON.stringify(codexMcpState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('CONFIGURED');
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP not configured when Codex TOML exists but has no sonarqube entry',
    async () => {
      harness.userHome.writeFile(join('.codex', 'config.toml'), '[other_section]\nkey = "value"\n');
      harness.state().withRawState(JSON.stringify(codexMcpState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('NOT CONFIGURED');
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP configured when valid Devin mcp_config.json exists',
    async () => {
      harness.userHome.writeFile(join('.config', 'devin', 'mcp_config.json'), VALID_MCP_CONFIG);
      harness.state().withRawState(JSON.stringify(devinMcpState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Devin');
      expect(result.stdout).toContain('CONFIGURED');
      expect(result.stdout).not.toContain('NOT CONFIGURED');
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP configured when valid OpenCode config exists',
    async () => {
      harness.userHome.writeFile(
        join('.config', 'opencode', 'opencode.json'),
        JSON.stringify({
          mcp: { sonarqube: { type: 'local', command: ['sonar', 'run', 'mcp'], enabled: true } },
        }),
      );
      harness.state().withRawState(JSON.stringify(openCodeMcpState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('CONFIGURED');
      expect(result.stdout).not.toContain('NOT CONFIGURED');
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP not configured when OpenCode config has no sonarqube entry',
    async () => {
      harness.userHome.writeFile(
        join('.config', 'opencode', 'opencode.json'),
        JSON.stringify({ mcp: { other: { type: 'local', command: ['x'] } } }),
      );
      harness.state().withRawState(JSON.stringify(openCodeMcpState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('NOT CONFIGURED');
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP invalid config when OpenCode sonarqube command is not an array',
    async () => {
      harness.userHome.writeFile(
        join('.config', 'opencode', 'opencode.json'),
        JSON.stringify({ mcp: { sonarqube: { type: 'local', command: 'sonar' } } }),
      );
      harness.state().withRawState(JSON.stringify(openCodeMcpState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('CONFIGURED / INVALID CONFIG');
    },
    { timeout: 15000 },
  );

  it(
    'recommends the OpenCode integrate command when the OpenCode MCP config is invalid',
    async () => {
      harness.userHome.writeFile(
        join('.config', 'opencode', 'opencode.json'),
        JSON.stringify({ mcp: { sonarqube: { type: 'local', command: 'sonar' } } }),
      );
      harness.state().withRawState(JSON.stringify(openCodeMcpState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Run 'sonar integrate opencode' to reinstall MCP");
      expect(result.stdout).not.toContain("Run 'sonar integrate claude'");
    },
    { timeout: 15000 },
  );

  it(
    'recommends the Grok Build integrate command when the Grok Build MCP config is invalid',
    async () => {
      harness.userHome.writeFile(
        join('.cursor', 'mcp.json'),
        JSON.stringify({ mcpServers: { sonarqube: { command: 'sonar' } } }),
      );
      harness.state().withRawState(JSON.stringify(grokBuildMcpState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Run 'sonar integrate grok-build' to reinstall MCP");
      expect(result.stdout).not.toContain("Run 'sonar integrate claude'");
      expect(result.stdout).not.toContain("Run 'sonar integrate cursor'");
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP invalid config when Codex TOML has malformed sonarqube entry',
    async () => {
      harness.userHome.writeFile(
        join('.codex', 'config.toml'),
        '[mcp_servers]\nsonarqube = "not-a-table"\n',
      );
      harness.state().withRawState(JSON.stringify(codexMcpState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('CONFIGURED / INVALID CONFIG');
    },
    { timeout: 15000 },
  );

  it(
    'shows MCP invalid config when Codex TOML is not valid TOML',
    async () => {
      harness.userHome.writeFile(join('.codex', 'config.toml'), '{not: valid toml!!!');
      harness.state().withRawState(JSON.stringify(codexMcpState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('CONFIGURED / INVALID CONFIG');
    },
    { timeout: 15000 },
  );

  it(
    'shows claude-code integration path from agentExtensions hook entry',
    async () => {
      harness.withExtraEnv({ CLAUDE_CONFIG_DIR: join(harness.userHome.path, 'custom claude') });
      harness.state().withRawState(
        JSON.stringify({
          version: '1.0',
          auth: { isAuthenticated: false, connections: [] },
          agents: {
            'claude-code': {
              configured: true,
              hooks: { installed: [] },
              skills: { installed: [] },
            },
          },
          config: { cliVersion: CLI_VERSION },
          dependencies: { installed: [] },
          telemetry: { enabled: false, firstUseDate: '', events: [] },
          agentExtensions: [
            {
              id: 'ext-1',
              agentId: 'claude-code',
              kind: 'hook',
              name: 'sonar-secrets',
              hookType: 'PreToolUse',
              projectRoot: harness.userHome.path,
              global: true,
              updatedByCliVersion: '0.14.0',
              updatedAt: new Date().toISOString(),
            },
          ],
          integrations: { installed: [] },
        }),
      );

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(normalizePath(result.stdout)).toContain('.claude/settings.json');
    },
    { timeout: 15000 },
  );

  it(
    'reports update check as unavailable when update server is unreachable',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      harness.state().withAuth(server.baseUrl(), 'my-token');

      // Override the binaries URL to an unreachable port so checkForUpdate throws
      // and the .catch(() => null) path is exercised
      const result = await harness.run('system status', {
        extraEnv: { SONARQUBE_CLI_BINARIES_URL: 'http://127.0.0.1:1' },
      });

      expect(result.exitCode).toBe(0);
      // No update recommendation when the update check fails
      expect(result.stdout).not.toContain('sonar update');
    },
    { timeout: 15000 },
  );

  it(
    'shows all dependency binaries when multiple entries exist in dependencies.installed',
    async () => {
      harness.state().withRawState(
        JSON.stringify(
          baseState({
            dependencies: {
              installed: [
                {
                  id: 'sonar-context-augmentation',
                  version: '0.12.0.1451',
                  path: '/fake/bin/sonar-context-augmentation',
                  updatedByCliVersion: '0.14.0',
                  updatedAt: new Date().toISOString(),
                },
                {
                  id: 'sca-scanner-cli',
                  version: '2025.6.0.14965',
                  path: '/fake/bin/sca-scanner-cli',
                  updatedByCliVersion: '0.14.0',
                  updatedAt: new Date().toISOString(),
                },
              ],
            },
          }),
        ),
      );

      const result = await harness.run('system status --format json');

      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout) as { binaries: Array<{ name: string }> };
      const names = json.binaries.map((b) => b.name);
      expect(names).toContain('Vortex Context');
      expect(names).toContain('Dependency Risks Scanner');
    },
    { timeout: 15000 },
  );

  it(
    'shows one entry per agent when multiple different integrations are installed',
    async () => {
      harness.state().withRawState(
        JSON.stringify(
          baseState({
            integrations: {
              installed: [
                makeInstallEntry(
                  'id-1',
                  'claude-code',
                  'sonar-secrets-hooks',
                  harness.userHome.path,
                  [
                    makeResource(
                      'r1',
                      'json-patch',
                      join(harness.userHome.path, '.claude', 'settings.json'),
                    ),
                  ],
                ),
                makeInstallEntry('id-2', 'codex', 'sonar-secrets-hooks', harness.userHome.path, [
                  makeResource(
                    'r2',
                    'json-patch',
                    join(harness.userHome.path, '.codex', 'hooks.json'),
                  ),
                ]),
              ],
            },
          }),
        ),
      );

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Claude Code');
      expect(result.stdout).toContain('Codex');
    },
    { timeout: 15000 },
  );

  it(
    'shows one entry per project when the same agent is installed in multiple projects',
    async () => {
      // The framework stores one InstalledIntegration per integrationId; each
      // project install adds a feature with its own targetRoot (scope: local).
      const rootA = join(harness.userHome.path, 'proj-a');
      const rootB = join(harness.userHome.path, 'proj-b');
      harness.state().withRawState(
        JSON.stringify(
          baseState({
            integrations: {
              installed: [
                {
                  id: 'test-id',
                  integrationId: 'claude-code',
                  installedByCliVersion: '0.14.0',
                  installedAt: new Date().toISOString(),
                  updatedByCliVersion: '0.14.0',
                  updatedAt: new Date().toISOString(),
                  features: [
                    {
                      featureId: 'sonar-secrets-hooks',
                      scope: 'local',
                      targetRoot: rootA,
                      installedByCliVersion: '0.14.0',
                      installedAt: new Date().toISOString(),
                      updatedByCliVersion: '0.14.0',
                      updatedAt: new Date().toISOString(),
                      dependencies: [],
                      operations: [],
                      resources: [
                        makeResource('r1', 'json-patch', join(rootA, '.claude', 'settings.json')),
                      ],
                    },
                    {
                      featureId: 'sonar-secrets-hooks',
                      scope: 'local',
                      targetRoot: rootB,
                      installedByCliVersion: '0.14.0',
                      installedAt: new Date().toISOString(),
                      updatedByCliVersion: '0.14.0',
                      updatedAt: new Date().toISOString(),
                      dependencies: [],
                      operations: [],
                      resources: [
                        makeResource('r2', 'json-patch', join(rootB, '.claude', 'settings.json')),
                      ],
                    },
                  ],
                },
              ],
            },
          }),
        ),
      );

      const result = await harness.run('system status --format json');

      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout) as { integrations: Array<{ id: string }> };
      expect(json.integrations.filter((i) => i.id === 'claude-code')).toHaveLength(2);
    },
    { timeout: 15000 },
  );

  it(
    'shows a single entry when sonar integrate claude is run from two different directories',
    async () => {
      // Every install is global now, so a second run from a different directory
      // reconciles the same global entry rather than adding a new one.
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      await harness.newFakeBinariesServer().start();
      harness.withAuth(server.baseUrl(), 'test-token');

      const sonarProps = [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join(
        '\n',
      );

      // Project A — default cwd
      harness.cwd.writeFile('sonar-project.properties', sonarProps);
      const resultA = await harness.run('integrate claude --non-interactive');
      expect(resultA.exitCode).toBe(0);

      // Preserve state written by project A so the next harness.run() doesn't overwrite it
      harness.state().withRawState(harness.stateJsonFile.asText());

      // Project B — sibling directory
      const projectBPath = join(harness.cwd.path, '..', 'project-b');
      mkdirSync(projectBPath, { recursive: true });
      writeFileSync(join(projectBPath, 'sonar-project.properties'), sonarProps);
      const resultB = await harness.run('integrate claude --non-interactive', {
        cwd: projectBPath,
      });
      expect(resultB.exitCode).toBe(0);

      // Preserve state after the second run before checking system status
      harness.state().withRawState(harness.stateJsonFile.asText());

      const result = await harness.run('system status --format json');
      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout) as { integrations: Array<{ id: string }> };
      expect(json.integrations.filter((i) => i.id === 'claude-code')).toHaveLength(1);
    },
    { timeout: 60000 },
  );

  it(
    'shows MCP status nested under Claude integration in text output',
    async () => {
      harness.userHome.writeFile('.claude.json', VALID_MCP_CONFIG);
      harness
        .state()
        .withRawState(JSON.stringify(mcpClaudeIntegrationState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      const lines = result.stdout.split('\n');
      // Find "Claude Code" line
      const claudeLineIdx = lines.findIndex((l) => l.includes('Claude Code'));
      expect(claudeLineIdx).toBeGreaterThanOrEqual(0);
      // MCP Server should appear indented after Claude Code, not as a separate top-level entry
      const nextLine = lines[claudeLineIdx + 1];
      expect(nextLine).toContain('MCP Server');
      expect(nextLine).toMatch(/^\s{4}•/); // indented with 4 spaces + bullet
    },
    { timeout: 15000 },
  );

  it(
    'includes MCP status per integration in JSON output',
    async () => {
      harness.userHome.writeFile('.claude.json', VALID_MCP_CONFIG);
      harness
        .state()
        .withRawState(JSON.stringify(mcpClaudeIntegrationState(harness.userHome.path)));

      const result = await harness.run('system status --format json');

      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout) as {
        integrations: Array<{ id: string; mcp?: { configured: boolean } }>;
      };
      const claudeIntegration = json.integrations.find((i) => i.id === 'claude-code');
      expect(claudeIntegration).toBeDefined();
      expect(claudeIntegration?.mcp).toBeDefined();
      expect(claudeIntegration?.mcp?.configured).toBe(true);
    },
    { timeout: 15000 },
  );

  it(
    'shows invalid MCP config under specific agent, not globally',
    async () => {
      const invalidConfig = JSON.stringify({ mcpServers: { sonarqube: null } });
      harness.userHome.writeFile('.claude.json', invalidConfig);
      harness
        .state()
        .withRawState(JSON.stringify(mcpClaudeIntegrationState(harness.userHome.path)));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Claude Code');
      expect(result.stdout).toContain('INVALID CONFIG');
      expect(result.stdout).toContain('RECOMMENDATIONS');
      expect(result.stdout).toContain('sonar integrate claude');
    },
    { timeout: 15000 },
  );

  it(
    'does not show MCP status when no agents have MCP configured',
    async () => {
      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      // Should not contain any "MCP Server" line when no MCP is configured
      const lines = result.stdout.split('\n');
      const mcpLines = lines.filter((line) => line.includes('• MCP Server:'));
      expect(mcpLines).toHaveLength(0);
    },
    { timeout: 15000 },
  );

  it(
    'shows separate MCP status for each integration when multiple have MCP configured',
    async () => {
      // Create state with multiple integrations, each with MCP
      const claudeGlobalRoot = harness.userHome.path;
      const copilotGlobalRoot = join(harness.userHome.path, '.copilot');
      mkdirSync(copilotGlobalRoot, { recursive: true });

      harness.userHome.writeFile('.claude.json', VALID_MCP_CONFIG);
      harness.userHome.writeFile('.copilot/mcp-config.json', VALID_MCP_CONFIG);

      const multiMcpState = baseState({
        integrations: {
          installed: [
            makeInstallEntry('claude-id', 'claude-code', 'mcp-server', claudeGlobalRoot, [
              makeResource('mcp-config', 'json-patch', join(claudeGlobalRoot, '.claude.json')),
            ]),
            makeInstallEntry('copilot-id', 'copilot-cli', 'mcp-server', copilotGlobalRoot, [
              makeResource('mcp-config', 'json-patch', join(copilotGlobalRoot, 'mcp-config.json')),
            ]),
          ],
        },
      });

      harness.state().withRawState(JSON.stringify(multiMcpState));

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      const stdout = result.stdout;

      // Both Claude Code and Copilot should appear
      expect(stdout).toContain('Claude Code');
      expect(stdout).toContain('Copilot');

      // Count MCP Server lines — should be 2 (one for each integration)
      const lines = stdout.split('\n');
      const mcpLines = lines.filter((line) => line.includes('• MCP Server:'));
      expect(mcpLines).toHaveLength(2);
      expect(lines.filter((line) => line.includes('MCP Runtime:'))).toHaveLength(0);

      // Both should show CONFIGURED status
      mcpLines.forEach((line) => {
        expect(line).toContain('CONFIGURED');
      });
    },
    { timeout: 15000 },
  );

  it(
    'shows correct MCP status per integration in JSON when multiple agents have MCP',
    async () => {
      const claudeGlobalRoot = harness.userHome.path;
      const copilotGlobalRoot = join(harness.userHome.path, '.copilot');
      mkdirSync(copilotGlobalRoot, { recursive: true });

      harness.userHome.writeFile('.claude.json', VALID_MCP_CONFIG);
      harness.userHome.writeFile('.copilot/mcp-config.json', VALID_MCP_CONFIG);

      const multiMcpState = baseState({
        integrations: {
          installed: [
            makeInstallEntry('claude-id', 'claude-code', 'mcp-server', claudeGlobalRoot, [
              makeResource('mcp-config', 'json-patch', join(claudeGlobalRoot, '.claude.json')),
            ]),
            makeInstallEntry('copilot-id', 'copilot-cli', 'mcp-server', copilotGlobalRoot, [
              makeResource('mcp-config', 'json-patch', join(copilotGlobalRoot, 'mcp-config.json')),
            ]),
          ],
        },
      });

      harness.state().withRawState(JSON.stringify(multiMcpState));

      const result = await harness.run('system status --format json');

      expect(result.exitCode).toBe(0);
      const json = JSON.parse(result.stdout) as {
        integrations: Array<{ id: string; mcp?: { configured: boolean } }>;
      };

      // Find both integrations
      const claude = json.integrations.find((i) => i.id === 'claude-code');
      const copilot = json.integrations.find((i) => i.id === 'copilot-cli');

      expect(claude).toBeDefined();
      expect(copilot).toBeDefined();

      // Both should have MCP configured
      expect(claude?.mcp?.configured).toBe(true);
      expect(copilot?.mcp?.configured).toBe(true);
    },
    { timeout: 15000 },
  );

  it.each(['secrets-detection', 'sonar-secrets-hooks'])(
    'shows Antigravity secrets hook and MCP status when both are configured (%s)',
    async (featureId) => {
      const scriptPath = join(harness.cwd.path, '.agents', 'sonar', 'hooks', hookScriptName());
      mkdirSync(join(harness.cwd.path, '.agents', 'sonar', 'hooks'), { recursive: true });
      writeFileSync(scriptPath, '#!/bin/bash\n');
      writeFileSync(
        join(harness.cwd.path, '.agents', 'hooks.json'),
        JSON.stringify({
          'sonar-secrets': {
            enabled: true,
            PreToolUse: [
              {
                matcher: 'view_file',
                hooks: [
                  {
                    command: formatAntigravityHookCommand(
                      join(ANTIGRAVITY_PROJECT_SONAR_HOOKS_DIR_FROM_AGENTS, hookScriptName()),
                    ),
                  },
                ],
              },
            ],
          },
        }),
      );
      harness.userHome.writeFile(join('.gemini', 'config', 'mcp_config.json'), VALID_MCP_CONFIG);
      harness
        .state()
        .withRawState(
          JSON.stringify(
            antigravityStatusState(harness.cwd.path, harness.userHome.path, 'project', featureId),
          ),
        );

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Antigravity');
      expect(result.stdout).toContain('Secrets Hook');
      expect(result.stdout).toContain('MCP Server');

      const jsonResult = await harness.run('system status --format json');
      expect(jsonResult.exitCode).toBe(0);
      const json = JSON.parse(jsonResult.stdout) as {
        integrations: Array<{
          id: string;
          hooks?: { valid: boolean };
          mcp?: { valid: boolean };
        }>;
      };
      const antigravity = json.integrations.find((entry) => entry.id === 'antigravity');
      expect(antigravity?.hooks?.valid).toBe(true);
      expect(antigravity?.mcp?.valid).toBe(true);
    },
    { timeout: 15000 },
  );

  it.each(['secrets-detection', 'sonar-secrets-hooks'])(
    'shows invalid Antigravity secrets hook config and recommends reinstall (%s)',
    async (featureId) => {
      mkdirSync(join(harness.cwd.path, '.agents'), { recursive: true });
      writeFileSync(
        join(harness.cwd.path, '.agents', 'hooks.json'),
        JSON.stringify({
          'sonar-secrets': {
            enabled: true,
            PreToolUse: [
              {
                matcher: 'view_file',
                hooks: [
                  {
                    command: formatAntigravityHookCommand(
                      join(harness.cwd.path, '.agents', 'sonar', 'hooks', hookScriptName()),
                    ),
                  },
                ],
              },
            ],
          },
        }),
      );
      harness.userHome.writeFile(join('.gemini', 'config', 'mcp_config.json'), VALID_MCP_CONFIG);
      harness
        .state()
        .withRawState(
          JSON.stringify(
            antigravityStatusState(harness.cwd.path, harness.userHome.path, 'project', featureId),
          ),
        );

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Antigravity');
      expect(result.stdout).toContain('Secrets Hook');
      expect(result.stdout).toContain('INVALID CONFIG');
      expect(result.stdout).toContain('RECOMMENDATIONS');
      expect(result.stdout).toContain('sonar integrate antigravity');
      expect(result.stdout).toContain('reinstall secrets hook configuration');

      const jsonResult = await harness.run('system status --format json');
      expect(jsonResult.exitCode).toBe(0);
      const json = JSON.parse(jsonResult.stdout) as {
        healthy: boolean;
        recommendations: string[];
        integrations: Array<{
          id: string;
          hooks?: { configured: boolean; valid: boolean };
        }>;
      };
      const antigravity = json.integrations.find((entry) => entry.id === 'antigravity');
      expect(antigravity?.hooks?.configured).toBe(true);
      expect(antigravity?.hooks?.valid).toBe(false);
      expect(json.healthy).toBe(false);
      expect(json.recommendations.some((r) => r.includes('sonar integrate antigravity'))).toBe(
        true,
      );
    },
    { timeout: 15000 },
  );

  it('shows NETWORK section with proxy when HTTPS_PROXY is set', async () => {
    const server = await harness.newFakeServer().withAuthToken('my-token').start();
    harness.state().withAuth(server.baseUrl(), 'my-token');

    const result = await harness.run('system status', {
      extraEnv: { HTTPS_PROXY: 'https://user:pass@proxy.corp.com:3128' },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('NETWORK');
    expect(result.stdout).toContain('HTTPS_PROXY, HTTP_PROXY, NO_PROXY environment variables');
    expect(result.stdout).toContain('***:***@proxy.corp.com');
    expect(result.stdout).not.toContain('Not all CLI features currently support');
  });

  it('shows NETWORK section with no-config message when no network env vars are set', async () => {
    const server = await harness.newFakeServer().withAuthToken('my-token').start();
    harness.state().withAuth(server.baseUrl(), 'my-token');

    const result = await harness.run('system status');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('NETWORK');
    expect(result.stdout).toContain('No advanced network configuration detected.');
  });

  describe('client certificate display', () => {
    const FIXTURE_DIR = join(import.meta.dir, '../../../fixtures/client-cert');
    const CERT_PATH = join(FIXTURE_DIR, 'client-cert.pem');
    const KEY_PATH = join(FIXTURE_DIR, 'client-key.pem');
    const KEY_PATH_ENCRYPTED = join(FIXTURE_DIR, 'client-key-encrypted-pkcs8.pem');
    const P12_PATH = join(FIXTURE_DIR, 'client-cert.p12');
    const P12_NO_PASSPHRASE_PATH = join(FIXTURE_DIR, 'client-cert-no-passphrase.p12');

    async function runStatus(extraEnv: Record<string, string>) {
      const server = await harness.newFakeServer().withAuthToken('my-token').start();
      harness.state().withAuth(server.baseUrl(), 'my-token');
      return harness.run('system status', { extraEnv });
    }

    it('does not show client certificate section when no cert env vars are set', async () => {
      const result = await runStatus({});

      expect(result.stdout).not.toContain('Client Certificate');
    });

    it('shows Certificate and Key lines and Passphrase: Not set for PEM cert without passphrase', async () => {
      const result = await runStatus({
        SONAR_TLS_CLIENT_CERT: CERT_PATH,
        SONAR_TLS_CLIENT_KEY_FILE: KEY_PATH,
      });

      expect(result.stdout).toContain('Client Certificate');
      expect(result.stdout).toContain(`Certificate: ${CERT_PATH}`);
      expect(result.stdout).toContain(`Key:         ${KEY_PATH}`);
      expect(result.stdout).toContain('Passphrase:  Not set');
    });

    it('shows Passphrase: Set for PEM cert with passphrase', async () => {
      const result = await runStatus({
        SONAR_TLS_CLIENT_CERT: CERT_PATH,
        SONAR_TLS_CLIENT_KEY_FILE: KEY_PATH_ENCRYPTED,
        SONAR_TLS_CLIENT_PASSPHRASE: 'testpassword',
      });

      expect(result.stdout).toContain(`Key:         ${KEY_PATH_ENCRYPTED}`);
      expect(result.stdout).toContain('Passphrase:  Set');
    });

    it('omits Key line and shows Passphrase: Set for PKCS12 cert', async () => {
      const result = await runStatus({
        SONAR_TLS_CLIENT_CERT: P12_PATH,
        SONAR_TLS_CLIENT_PASSPHRASE: 'testpassword',
      });

      expect(result.stdout).toContain('Client Certificate');
      expect(result.stdout).toContain(`Certificate: ${P12_PATH}`);
      expect(result.stdout).not.toContain('Key:');
      expect(result.stdout).toContain('Passphrase:  Set');
    });

    it('shows error line in NETWORK section when client certificate configuration is invalid', async () => {
      // PEM cert without key file triggers a config error
      const result = await runStatus({ SONAR_TLS_CLIENT_CERT: CERT_PATH });

      expect(result.stdout).toContain('Client Certificate');
      expect(result.stderr).toContain('✗');
    });

    it('shows Fix client certificate recommendation when client certificate configuration is invalid', async () => {
      const result = await runStatus({ SONAR_TLS_CLIENT_CERT: CERT_PATH });

      expect(result.stdout).toContain('RECOMMENDATIONS');
      expect(result.stdout).toContain('Fix client certificate configuration');
    });

    describe('JSON output (buildClientCertJson)', () => {
      async function runStatusJson(extraEnv: Record<string, string>) {
        const server = await harness.newFakeServer().withAuthToken('my-token').start();
        harness.state().withAuth(server.baseUrl(), 'my-token');
        const result = await harness.run('system status --format json', { extraEnv });
        return (JSON.parse(result.stdout) as { network: { clientCertificate: unknown } }).network
          .clientCertificate;
      }

      it('returns null when no client certificate env vars are set', async () => {
        expect(await runStatusJson({})).toBeNull();
      });

      it('includes certPath, keyPath, and passphraseSet: false for PEM cert without passphrase', async () => {
        const cert = await runStatusJson({
          SONAR_TLS_CLIENT_CERT: CERT_PATH,
          SONAR_TLS_CLIENT_KEY_FILE: KEY_PATH,
        });
        expect(cert).toMatchObject({
          certPath: CERT_PATH,
          keyPath: KEY_PATH,
          passphraseSet: false,
        });
      });

      it('sets passphraseSet: true for PEM cert with passphrase', async () => {
        const cert = await runStatusJson({
          SONAR_TLS_CLIENT_CERT: CERT_PATH,
          SONAR_TLS_CLIENT_KEY_FILE: KEY_PATH_ENCRYPTED,
          SONAR_TLS_CLIENT_PASSPHRASE: 'testpassword',
        });
        expect(cert).toMatchObject({ passphraseSet: true });
      });

      it('sets passphraseSet: false for empty-string passphrase', async () => {
        const cert = await runStatusJson({
          SONAR_TLS_CLIENT_CERT: CERT_PATH,
          SONAR_TLS_CLIENT_KEY_FILE: KEY_PATH,
          SONAR_TLS_CLIENT_PASSPHRASE: '',
        });
        expect(cert).toMatchObject({ passphraseSet: false });
      });

      it('omits keyPath for PKCS12 cert and sets passphraseSet: true', async () => {
        const cert = (await runStatusJson({
          SONAR_TLS_CLIENT_CERT: P12_PATH,
          SONAR_TLS_CLIENT_PASSPHRASE: 'testpassword',
        })) as Record<string, unknown>;
        expect(cert).toMatchObject({ certPath: P12_PATH, passphraseSet: true });
        expect(cert).not.toHaveProperty('keyPath');
      });

      it('omits keyPath for PKCS12 cert and sets passphraseSet: false when no passphrase', async () => {
        const cert = (await runStatusJson({
          SONAR_TLS_CLIENT_CERT: P12_NO_PASSPHRASE_PATH,
        })) as Record<string, unknown>;
        expect(cert).toMatchObject({ certPath: P12_NO_PASSPHRASE_PATH, passphraseSet: false });
        expect(cert).not.toHaveProperty('keyPath');
      });

      it('returns error object when client certificate configuration is invalid', async () => {
        // PEM cert without key file triggers a config error
        const cert = await runStatusJson({ SONAR_TLS_CLIENT_CERT: CERT_PATH });
        expect(cert).toMatchObject({ error: expect.any(String) });
      });
    });
  });

  describe('VORTEX section', () => {
    const ORG_KEY = 'my-org';
    const ORG_UUID = 'my-org-uuid';
    const TOKEN = 'cloud-token';

    async function setupVortex(options: {
      sqaa?: { allowed?: boolean; hasEntitlement?: boolean };
      cag?: {
        allowed?: boolean;
        hasEntitlement?: boolean;
        consumption?: { consumed: number; limit: number };
      };
      member?: boolean;
    }): Promise<{ extraEnv: Record<string, string> }> {
      const builder = harness.newFakeServer().withAuthToken(TOKEN);
      if (options.member !== false) {
        builder.withOrganizations([{ key: ORG_KEY, name: 'My Org' }]);
      } else {
        builder.withVisibleOrganizations([{ key: ORG_KEY, name: 'My Org' }]);
      }
      if (options.sqaa) {
        builder.withSqaaEntitlement(ORG_KEY, ORG_UUID, options.sqaa);
      }
      if (options.cag) {
        builder.withCagEntitlement(ORG_KEY, ORG_UUID, options.cag);
      }
      const server = await builder.start();
      harness.state().withAuth(server.baseUrl(), TOKEN, ORG_KEY);
      return {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: server.baseUrl(),
          SONARQUBE_CLI_SONARCLOUD_API_URL: server.baseUrl(),
        },
      };
    }

    it(
      'shows Not entitled but stays healthy when Vortex is not installed',
      async () => {
        const { extraEnv } = await setupVortex({
          sqaa: { allowed: false, hasEntitlement: false },
          cag: { allowed: false, hasEntitlement: false },
        });

        const result = await harness.run('system status', { extraEnv });

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('VORTEX');
        expect(result.stdout).toContain('Not entitled');
        expect(result.stdout).toContain('SYSTEM CHECK: Healthy');
        expect(result.stdout).not.toContain("Re-enable Vortex for organization 'my-org'");

        const jsonResult = await harness.run('system status --format json', { extraEnv });
        const json = JSON.parse(jsonResult.stdout) as {
          healthy: boolean;
          vortex: { applicable: boolean; status: string };
        };
        expect(json.vortex).toEqual({ applicable: true, status: 'not_entitled' });
        expect(json.healthy).toBe(true);
      },
      { timeout: 15000 },
    );

    it(
      'reports an organization membership mismatch instead of a failed Vortex check',
      async () => {
        const { extraEnv } = await setupVortex({ member: false });

        const result = await harness.run('system status', { extraEnv });

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('VORTEX');
        expect(result.stdout).toContain(
          'Configured organization is not accessible with this token',
        );
        expect(result.stdout).not.toContain('Unknown (check failed)');

        const jsonResult = await harness.run('system status --format json', { extraEnv });
        const json = JSON.parse(jsonResult.stdout) as {
          vortex: { applicable: boolean; status: string };
        };
        expect(json.vortex).toEqual({ applicable: true, status: 'organization_not_accessible' });
      },
      { timeout: 15000 },
    );

    it(
      'flips the command unhealthy on entitlement loss when Vortex is installed',
      async () => {
        const { extraEnv } = await setupVortex({
          sqaa: { allowed: false, hasEntitlement: false },
          cag: { allowed: false, hasEntitlement: false },
        });
        harness
          .state()
          .withInstalledIntegrationFeature(
            claudeIntegration,
            CLAUDE_VORTEX_FEATURE_ID,
            'project',
            harness.cwd.path,
          );

        const result = await harness.run('system status', { extraEnv });

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('VORTEX');
        expect(result.stdout).toContain('Not entitled');
        expect(result.stderr).toContain('Issues found');
        expect(result.stdout).toContain('RECOMMENDATIONS');
        expect(result.stdout).toContain("Re-enable Vortex for organization 'my-org'");

        const jsonResult = await harness.run('system status --format json', { extraEnv });
        const json = JSON.parse(jsonResult.stdout) as {
          healthy: boolean;
          vortex: { applicable: boolean; status: string };
        };
        expect(json.vortex).toEqual({ applicable: true, status: 'not_entitled' });
        expect(json.healthy).toBe(false);
      },
      { timeout: 15000 },
    );

    it(
      'stays healthy and omits usage numbers on over_consumption',
      async () => {
        // consumption is set on the fixture to prove it's dropped deliberately, not
        // just because the fake server never sends it.
        const { extraEnv } = await setupVortex({
          sqaa: { allowed: true, hasEntitlement: true },
          cag: {
            allowed: false,
            hasEntitlement: true,
            consumption: { consumed: 1_000_000, limit: 1_000_000 },
          },
        });

        const result = await harness.run('system status', { extraEnv });

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('VORTEX');
        expect(result.stdout).toContain('Active (quota exhausted)');
        expect(result.stdout).not.toContain('Usage limit:');
        expect(result.stdout).toContain('SYSTEM CHECK: Healthy');
        expect(result.stdout).not.toContain('Re-enable Vortex');

        const jsonResult = await harness.run('system status --format json', { extraEnv });
        const json = JSON.parse(jsonResult.stdout) as {
          healthy: boolean;
          vortex: { applicable: boolean; status: string; consumption?: unknown };
        };
        expect(json.vortex).toEqual({ applicable: true, status: 'over_consumption' });
        expect(json.healthy).toBe(true);
      },
      { timeout: 15000 },
    );

    it(
      'shows Active with a usage percentage when entitled and consuming normally',
      async () => {
        const { extraEnv } = await setupVortex({
          sqaa: { allowed: true, hasEntitlement: true },
          cag: {
            allowed: true,
            hasEntitlement: true,
            consumption: { consumed: 15860, limit: 1000000 },
          },
        });

        const result = await harness.run('system status', { extraEnv });

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('VORTEX');
        expect(result.stdout).toContain('Active');
        expect(result.stdout).toContain('Usage limit: 15,860 / 1,000,000 (1.6%)');
        expect(result.stdout).toContain('SYSTEM CHECK: Healthy');
      },
      { timeout: 15000 },
    );

    it(
      'reports unsupported with the Server requirements when entitlement hubs are absent',
      async () => {
        const server = await harness.newFakeServer().withAuthToken(TOKEN).start();
        harness.state().withAuth(server.baseUrl(), TOKEN);

        const result = await harness.run('system status');

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('VORTEX');
        expect(result.stdout).toContain('Unsupported');
        expect(result.stdout).toContain('SonarQube Server 2026.5 Enterprise or later');
        expect(result.stdout).not.toMatch(/A3S|CAG/);
        expect(result.stdout).not.toContain('Not entitled');

        const jsonResult = await harness.run('system status --format json');
        const json = JSON.parse(jsonResult.stdout) as { vortex: unknown };
        expect(json.vortex).toEqual({ applicable: true, status: 'unsupported' });
      },
      { timeout: 15000 },
    );
  });
});
