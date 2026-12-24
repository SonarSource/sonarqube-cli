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

// Integration tests for `sonar integrate claude`

import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { CLAUDE_VORTEX_FEATURE_ID } from '@/commands/integrate/_common/vortex.ts';
import { claudeIntegration } from '@/commands/integrate/claude/declaration.ts';
import { detectPlatform } from '@/core/host/environment/platform-detector.ts';
import { buildLocalBinaryName } from '@/core/host/install/secrets.ts';

import {
  expectAgentPromptHint,
  expectNoAgentPromptHint,
} from '../../../_common/agent-hint-assertions.js';
import {
  type CliResult,
  hookScriptName,
  hookScriptPath,
  IS_WINDOWS,
  normalizePath,
  TestHarness,
} from '../../harness';
import { chooseCustomize, skipPluginChange } from './integrate-test-helpers';
import { findInstalledFeature, getInstalledIntegration } from './state-helpers';

function findClaudeFeature(harness: TestHarness, featureId: string, scope?: string) {
  return findInstalledFeature(harness, 'claude-code', featureId, scope);
}

describe('integrate claude', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    await harness.newFakeBinariesServer().start();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  // --- Without --non-interactive (auth succeeds, no repair triggered) ---

  it.skipIf(IS_WINDOWS)(
    'warns when MCP is configured without a container runtime',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('test-token').start();
      harness.withAuth(server.baseUrl(), 'test-token');

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: { PATH: harness.cwd.path },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain(
        'SonarQube MCP Server needs Docker, Podman, or nerdctl',
      );
    },
    { timeout: 30000 },
  );

  it(
    'performs full integration with auth from state and URL from sonar-project.properties',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(0);
      expect(harness.userHome.exists('.claude', 'settings.json')).toBe(true);
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-secrets',
          'build-scripts',
          hookScriptName('pretool-secrets'),
        ),
      ).toBe(true);

      // Pre-install "What will be installed" summary box
      expect(result.stdout).toContain('What will be installed');

      // Completion summary
      expect(result.stdout).toContain('Installed');
      expect(result.stdout).toContain('Setup complete!');
      expect(result.stderr).toContain('MCP container networking:');
      expect(result.stderr).toContain('mcp.container.serverUrl');
      expect(result.stdout).toContain('secrets detection');
      expect(result.stdout).toContain('paste this into your agent');
    },
    { timeout: 30000 },
  );

  it(
    'records declarative Claude features in integrations.installed for global installs',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(0);

      const state = harness.stateJsonFile.asJson();
      const claudeIntegration = state.integrations.installed.find(
        (integration: { integrationId: string }) => integration.integrationId === 'claude-code',
      );

      expect(claudeIntegration).toBeDefined();
      expect(
        claudeIntegration.features
          .map((feature: { featureId: string }) => feature.featureId)
          .sort(),
      ).toEqual(['agent-plugin', 'mcp-server', 'secrets-detection']);

      const secretsHooksFeature = claudeIntegration.features.find(
        (feature: { featureId: string }) => feature.featureId === 'secrets-detection',
      );
      const mcpFeature = claudeIntegration.features.find(
        (feature: { featureId: string }) => feature.featureId === 'mcp-server',
      );
      expect(secretsHooksFeature).toMatchObject({
        scope: 'global',
        dependencies: [{ id: 'sonar-secrets' }],
      });
      expect(mcpFeature).toMatchObject({
        resources: [
          {
            id: 'mcp-config',
            resourceType: 'json-patch',
            path: harness.userHome.file('.claude.json').path,
          },
        ],
        operations: [],
      });
      expect(state.dependencies.installed).toMatchObject([
        {
          id: 'sonar-secrets',
        },
      ]);
    },
    { timeout: 30000 },
  );

  it(
    'fails when the existing Claude settings file contains invalid JSON',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );
      harness.userHome.writeFile('.claude/settings.json', '{ invalid json');

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('settings.json contains invalid JSON');
      expect(output).toContain('Please fix or delete it and re-run.');
    },
    { timeout: 30000 },
  );

  it(
    'fails when the existing Claude MCP config file contains invalid JSON',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );
      harness.userHome.writeFile('.claude.json', '{ invalid json');

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('.claude.json contains invalid JSON');
      expect(output).toContain('Please fix or delete it and re-run.');
    },
    { timeout: 30000 },
  );

  it(
    'uses SONARQUBE_CLI_TOKEN + SONARQUBE_CLI_SERVER env vars for full integration',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('env-token')
        .withProject('env-project')
        .start();

      // sonar-project.properties has only the project key — no sonar.host.url,
      // so the server URL must come exclusively from SONARQUBE_CLI_SERVER env var
      harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=env-project');

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_TOKEN: 'env-token',
          SONARQUBE_CLI_SERVER: server.baseUrl(),
        },
      });

      expect(result.exitCode).toBe(0);
      expect(harness.userHome.exists('.claude', 'settings.json')).toBe(true);
    },
    { timeout: 30000 },
  );

  it(
    'uses keychain token for full integration',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('keychain-token')
        .withProject('keychain-project')
        .start();
      harness.withAuth(server.baseUrl(), 'keychain-token');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=keychain-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(0);
      expect(harness.userHome.exists('.claude', 'settings.json')).toBe(true);
    },
    { timeout: 30000 },
  );

  it(
    'installs secrets-only hooks when sonar-project.properties has URL but no project key',
    async () => {
      const server = await harness.newFakeServer().start();
      harness.withAuth(server.baseUrl(), 'some-token');
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile('sonar-project.properties', `sonar.host.url=${server.baseUrl()}`);

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(0);
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-secrets',
          'build-scripts',
          hookScriptName('pretool-secrets'),
        ),
      ).toBe(true);
    },
    { timeout: 30000 },
  );

  // --- Without --non-interactive (interactive browser auth via browserToken) ---

  it(
    'aborts when stored token fails setup summary validation',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('browser-token')
        .withProject('browser-project')
        .start();

      harness.withAuth(server.baseUrl(), 'initial-invalid-token');
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=browser-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive', {
        browserToken: 'browser-token',
      });

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('Token is invalid');
      expect(harness.userHome.exists('.claude', 'settings.json')).toBe(false);
    },
    { timeout: 30000 },
  );

  // --- With --non-interactive ---

  it(
    'aborts before installing hooks when token is invalid (--non-interactive)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('valid-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'wrong-token');
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('Token is invalid');
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-secrets',
          'build-scripts',
          hookScriptName('pretool-secrets'),
        ),
      ).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'aborts when token is invalid and --non-interactive (no degraded install)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('some-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'wrong-token');
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('Token is invalid');
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-secrets',
          'build-scripts',
          hookScriptName('pretool-secrets'),
        ),
      ).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'does not open browser when env vars are set but token is invalid (env vars imply non-interactive)',
    async () => {
      // When SONARQUBE_CLI_TOKEN + SONARQUBE_CLI_SERVER are set but the token is rejected by the
      // server, setup summary validation fails fast without opening a browser.
      const server = await harness
        .newFakeServer()
        .withAuthToken('valid-token') // server only accepts 'valid-token'
        .withProject('my-project')
        .start();
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_TOKEN: 'invalid-token', // rejected by server
          SONARQUBE_CLI_SERVER: server.baseUrl(),
          // no browserToken: if browser auth is triggered the test times out
        },
      });

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('Token is invalid');
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-secrets',
          'build-scripts',
          hookScriptName('pretool-secrets'),
        ),
      ).toBe(false);
    },
    { timeout: 15000 },
  );

  it(
    'warns about missing SONARQUBE_CLI_SERVER when only SONARQUBE_CLI_TOKEN is set',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('some-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'some-token');
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: { SONARQUBE_CLI_TOKEN: 'some-token' },
      });

      expect(result.exitCode).toBe(0);
      // warn() outputs to stderr
      expect(result.stderr).toContain('SONARQUBE_CLI_SERVER');
    },
    { timeout: 30000 },
  );

  it(
    'uses auth server URL and makes requests to the server',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.state().withSecretsBinaryInstalled();

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(0);
      const requests = server.getRecordedRequests();
      expect(requests.length).toBeGreaterThan(0);
    },
    { timeout: 30000 },
  );

  it(
    'installs settings.json with PreToolUse hook on full integration',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(0);
      const claudeSettingsFile = harness.userHome.file('.claude', 'settings.json');
      expect(claudeSettingsFile.exists()).toBe(true);
      const settings = claudeSettingsFile.asJson();
      expect(settings.hooks?.PreToolUse).toBeDefined();
    },
    { timeout: 30000 },
  );

  it(
    'pretool-secrets script exists and is executable after integration',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      await harness.run('integrate claude --non-interactive');

      const preToolScriptFile = harness.userHome.file(
        '.claude',
        'hooks',
        'sonar-secrets',
        'build-scripts',
        hookScriptName('pretool-secrets'),
      );
      expect(preToolScriptFile.exists()).toBe(true);
      expect(preToolScriptFile.isExecutable).toBe(true);
      expect(preToolScriptFile.asText()).toContain('sonar hook claude-pre-tool-use');
    },
    { timeout: 30000 },
  );
  it(
    'prompt-secrets.sh uses correct subcommand (sonar hook claude-prompt-submit) after integration',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      await harness.run('integrate claude --non-interactive');

      const promptScriptContent = harness.userHome
        .file(
          '.claude',
          'hooks',
          'sonar-secrets',
          'build-scripts',
          hookScriptName('prompt-secrets'),
        )
        .asText();
      expect(promptScriptContent).toContain('sonar hook claude-prompt-submit');
      expect(promptScriptContent).not.toContain('sonar analyze --file');
    },
    { timeout: 30000 },
  );

  it(
    'exits with code 1 and prompts to authenticate when no auth is configured',
    async () => {
      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(1);
      const output = result.stdout + result.stderr;
      expect(output).toContain('❌ Not authenticated.');
      expect(output).toContain('separate terminal');
      expect(output).toContain('Do not paste a token');
    },
    { timeout: 15000 },
  );
});

// ─── SQAA entitlement guard ────────────────────────────────────────────────────

describe('integrate claude — Vortex entitlement guard', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'installs PostToolUse SQAA hook when Cloud org has Vortex entitlement (repair path)',
    async () => {
      harness.state().withContextAugmentationBinaryInstalled();
      const server = await harness
        .newFakeServer()
        .withAuthToken('cloud-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .withVortexEntitlement('my-org', 'test-uuid-1234')
        .withProject('my-project')
        .start();

      // Point both Cloud URL constants at the fake server so SONARCLOUD_HOSTNAME check passes
      // and getOrganizationId / checkHubEntitlement hit the same fake server
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, 'cloud-token', 'my-org');
      harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=my-project');

      const result = await harness.run(`integrate claude --non-interactive`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const settings = harness.userHome.file('.claude', 'settings.json').asJson();
      expect(settings.hooks?.PostToolUse).toBeDefined();
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-sqaa',
          'build-scripts',
          hookScriptName('posttool-sqaa'),
        ),
      ).toBe(true);
      expect(
        harness.userHome
          .file('.claude', 'hooks', 'sonar-sqaa', 'build-scripts', hookScriptName('posttool-sqaa'))
          .asText(),
      ).toContain('sonar hook claude-post-tool-use');
      expect(harness.userHome.exists('.claude', 'CLAUDE.md')).toBe(false);
      expect(settings.hooks?.Stop).toBeDefined();
      expect(settings.hooks?.SubagentStop).toBeUndefined();
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-stop',
          'build-scripts',
          hookScriptName('stop'),
        ),
      ).toBe(true);
      expect(
        harness.userHome
          .file('.claude', 'hooks', 'sonar-stop', 'build-scripts', hookScriptName('stop'))
          .asText(),
      ).toContain('sonar hook agent-stop --agent claude');
      expect(findClaudeFeature(harness, CLAUDE_VORTEX_FEATURE_ID)?.scope).toBe('global');
    },
    { timeout: 30000 },
  );

  it(
    'installs PostToolUse and PostToolUseFailure Context Augmentation hook when org is Vortex-entitled and CAG-hook-allowlisted',
    async () => {
      harness.state().withContextAugmentationBinaryInstalled();
      const server = await harness
        .newFakeServer()
        .withAuthToken('cloud-token')
        .withOrganizations([{ key: 'denis-troller-sonar', name: 'Denis Troller Sonar' }])
        .withVortexEntitlement('denis-troller-sonar', 'test-uuid-1234')
        .withProject('my-project')
        .start();

      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, 'cloud-token', 'denis-troller-sonar');
      harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=my-project');

      const result = await harness.run(`integrate claude --non-interactive`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const settings = harness.userHome.file('.claude', 'settings.json').asJson();
      // SQAA and CAG share one PostToolUse entry (union matcher) via the dispatch container.
      expect(settings.hooks?.PostToolUse).toHaveLength(1);
      const postToolMatcher = settings.hooks?.PostToolUse?.[0]?.matcher?.split('|') ?? [];
      for (const tool of ['Edit', 'Write', 'Bash', 'PowerShell', 'Monitor', 'Read']) {
        expect(postToolMatcher).toContain(tool);
      }
      expect(settings.hooks?.PostToolUseFailure).toHaveLength(1);
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-sqaa',
          'build-scripts',
          hookScriptName('posttool-sqaa'),
        ),
      ).toBe(true);
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-posttoolusefailure',
          'build-scripts',
          hookScriptName('posttoolusefailure'),
        ),
      ).toBe(true);
      expect(
        harness.userHome
          .file(
            '.claude',
            'hooks',
            'sonar-posttoolusefailure',
            'build-scripts',
            hookScriptName('posttoolusefailure'),
          )
          .asText(),
      ).toContain('sonar hook claude-post-tool-use-failure');
    },
    { timeout: 30000 },
  );

  it(
    'does not install the Context Augmentation hook when org is Vortex-entitled but not CAG-hook-allowlisted',
    async () => {
      harness.state().withContextAugmentationBinaryInstalled();
      const server = await harness
        .newFakeServer()
        .withAuthToken('cloud-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .withVortexEntitlement('my-org', 'test-uuid-1234')
        .withProject('my-project')
        .start();

      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, 'cloud-token', 'my-org');
      harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=my-project');

      const result = await harness.run(`integrate claude --non-interactive`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const settings = harness.userHome.file('.claude', 'settings.json').asJson();
      // Only SQAA's own matcher remains — CAG never contributed to the union.
      expect(settings.hooks?.PostToolUse).toHaveLength(1);
      expect(settings.hooks?.PostToolUse?.[0]?.matcher).toBe('Edit|Write');
      expect(settings.hooks?.PostToolUseFailure).toBeUndefined();
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-posttoolusefailure',
          'build-scripts',
          hookScriptName('posttoolusefailure'),
        ),
      ).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'does not install PostToolUse SQAA hook when org has no Vortex entitlement (repair path)',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('cloud-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .withVortexEntitlement('my-org', 'test-uuid-1234', {
          allowed: false,
          hasEntitlement: false,
        })
        .start();

      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, 'cloud-token', 'my-org');

      const result = await harness.run(`integrate claude --non-interactive`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const settings = harness.userHome.file('.claude', 'settings.json').asJson();
      expect(settings.hooks?.PostToolUse).toBeUndefined();
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-sqaa',
          'build-scripts',
          hookScriptName('posttool-sqaa'),
        ),
      ).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'installs the SQAA hook and warns when the org is entitled but over its usage limit',
    async () => {
      harness.state().withContextAugmentationBinaryInstalled();
      const server = await harness
        .newFakeServer()
        .withAuthToken('cloud-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .withVortexEntitlement('my-org', 'test-uuid-1234', {
          allowed: false,
          hasEntitlement: true,
        })
        .withProject('my-project')
        .start();

      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, 'cloud-token', 'my-org');
      harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=my-project');

      const result = await harness.run(`integrate claude --non-interactive`, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toContain(
        'The Vortex usage limit has been reached',
      );
      const settings = harness.userHome.file('.claude', 'settings.json').asJson();
      expect(settings.hooks?.PostToolUse).toBeDefined();
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-sqaa',
          'build-scripts',
          hookScriptName('posttool-sqaa'),
        ),
      ).toBe(true);
    },
    { timeout: 30000 },
  );

  it(
    'installs Vortex under the home directory when the org is entitled',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('cloud-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .withVortexEntitlement('my-org', 'test-uuid-1234')
        .withProject('my-project')
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, 'cloud-token', 'my-org');

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      expect(harness.cwd.exists('CLAUDE.md')).toBe(false);

      expect(
        harness.userHome
          .file('.claude', 'hooks', 'sonar-sqaa', 'build-scripts', hookScriptName('posttool-sqaa'))
          .asText(),
      ).toContain('sonar hook claude-post-tool-use');
      const settings = harness.userHome.file('.claude', 'settings.json').asJson();
      expect(settings.hooks?.PostToolUse).toBeDefined();
      expect(settings.hooks?.Stop).toBeDefined();
      expect(
        harness.userHome
          .file('.claude', 'hooks', 'sonar-stop', 'build-scripts', hookScriptName('stop'))
          .asText(),
      ).toContain('sonar hook agent-stop --agent claude');

      expect(findClaudeFeature(harness, CLAUDE_VORTEX_FEATURE_ID)?.scope).toBe('global');
    },
    { timeout: 30000 },
  );
});

// ─── Local vs Global file placement ──────────────────────────────────────────

describe('integrate claude — file placement (local vs global)', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  // ─── Global (the only scope) ────────────────────────────────────────────────

  describe('global hooks', () => {
    it(
      'writes hook scripts and settings.json to $HOME/.claude/',
      async () => {
        const server = await harness
          .newFakeServer()
          .withAuthToken('tok')
          .withProject('proj')
          .start();
        harness.withAuth(server.baseUrl(), 'tok');
        harness.cwd.writeFile(
          'sonar-project.properties',
          [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
        );

        const result = await harness.run('integrate claude --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(harness.userHome.exists('.claude', 'settings.json')).toBe(true);
        expect(
          harness.userHome.exists(
            '.claude',
            'hooks',
            'sonar-secrets',
            'build-scripts',
            hookScriptName('pretool-secrets'),
          ),
        ).toBe(true);
        expect(
          harness.userHome.exists(
            '.claude',
            'hooks',
            'sonar-secrets',
            'build-scripts',
            hookScriptName('prompt-secrets'),
          ),
        ).toBe(true);
      },
      { timeout: 30000 },
    );

    it(
      'does not create .claude/ inside the project directory',
      async () => {
        const server = await harness
          .newFakeServer()
          .withAuthToken('tok')
          .withProject('proj')
          .start();
        harness.withAuth(server.baseUrl(), 'tok');
        harness.cwd.writeFile(
          'sonar-project.properties',
          [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
        );

        await harness.run('integrate claude --non-interactive');

        // Project-level .claude/ must NOT be created
        expect(harness.cwd.exists('.claude')).toBe(false);
      },
      { timeout: 30000 },
    );

    it(
      'registers hook commands with absolute paths pointing to $HOME',
      async () => {
        const server = await harness
          .newFakeServer()
          .withAuthToken('tok')
          .withProject('proj')
          .start();
        harness.withAuth(server.baseUrl(), 'tok');
        harness.cwd.writeFile(
          'sonar-project.properties',
          [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
        );

        await harness.run('integrate claude --non-interactive');

        const settings = harness.userHome.file('.claude', 'settings.json').asJson();
        const preToolPath = hookScriptPath(String(settings.hooks.PreToolUse[0].hooks[0].command));
        const promptPath = hookScriptPath(
          String(settings.hooks.UserPromptSubmit[0].hooks[0].command),
        );
        const homePath = normalizePath(harness.userHome.path);

        // Must be absolute paths rooted at harness.homeDir
        expect(isAbsolute(preToolPath)).toBe(true);
        expect(preToolPath.startsWith(homePath)).toBe(true);
        expect(isAbsolute(promptPath)).toBe(true);
        expect(promptPath.startsWith(homePath)).toBe(true);
      },
      { timeout: 30000 },
    );

    it(
      'keeps an existing project-scoped install (from an older CLI) and adds a global one (CLI-148)',
      async () => {
        const server = await harness
          .newFakeServer()
          .withAuthToken('tok')
          .withProject('proj')
          .start();
        harness.withAuth(server.baseUrl(), 'tok');
        harness.cwd.writeFile(
          'sonar-project.properties',
          [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
        );

        // Simulate a previous project-level integration recorded in declarative state
        // (e.g. from a pre-CLI-990 install).
        const projectRoot = realpathSync(harness.cwd.path);
        harness
          .state()
          .withInstalledIntegrationFeature(
            claudeIntegration,
            'secrets-detection',
            'project',
            projectRoot,
          );

        const result = await harness.run('integrate claude --non-interactive');

        expect(result.exitCode).toBe(0);

        // The pre-existing project-scoped feature must survive a global run
        expect(findClaudeFeature(harness, 'secrets-detection', 'project')).toBeDefined();

        // The global secrets-hooks feature is also recorded.
        expect(findClaudeFeature(harness, 'secrets-detection', 'global')).toBeDefined();

        // This connection has no Vortex entitlement, so nothing Vortex is recorded.
        expect(findClaudeFeature(harness, CLAUDE_VORTEX_FEATURE_ID)).toBeUndefined();
      },
      { timeout: 30000 },
    );

    it(
      'writes the sonarqube MCP server entry to $HOME/.claude.json',
      async () => {
        const server = await harness
          .newFakeServer()
          .withAuthToken('tok')
          .withProject('proj')
          .start();
        harness.withAuth(server.baseUrl(), 'tok');
        harness.cwd.writeFile(
          'sonar-project.properties',
          [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
        );

        const result = await harness.run('integrate claude --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(harness.userHome.exists('.claude.json')).toBe(true);
        const mcp = harness.userHome.file('.claude.json').asJson() as {
          mcpServers?: { sonarqube?: { command?: string; args?: string[] } };
        };
        expect(mcp.mcpServers?.sonarqube?.command).toBe('sonar');
        expect(mcp.mcpServers?.sonarqube?.args?.slice(0, 2)).toEqual(['run', 'mcp']);
        expect(mcp.mcpServers?.sonarqube?.args ?? []).not.toContain('--project');

        // Project directory must not receive the MCP config on a global install.
        expect(harness.cwd.exists('.mcp.json')).toBe(false);

        expect(findClaudeFeature(harness, 'mcp-server', 'global')).toBeDefined();
      },
      { timeout: 30000 },
    );
  });
});

// ─── Argument validation ──────────────────────────────────────────────────────

// ─── Legacy state migration ────────────────────────────────────────────────────

describe('integrate — argument validation', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'exits with code 1 when an unsupported tool argument is provided',
    async () => {
      const result = await harness.run('integrate gemini');

      expect(result.exitCode).toBe(1);
      expect(result.stdout + result.stderr).toContain("❌ error: unknown command 'gemini'");
    },
    { timeout: 15000 },
  );
});

// ─── sonar-secrets auto-install ───────────────────────────────────────────────

describe('integrate claude — sonar-secrets auto-install', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'downloads and installs sonar-secrets when binary is not present',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      await harness.newFakeBinariesServer().start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(0);
      expect(harness.cliHome.file('bin', buildLocalBinaryName(detectPlatform())).exists()).toBe(
        true,
      );
    },
    { timeout: 30000 },
  );

  it(
    'aborts integration when sonar-secrets download fails',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      await harness.newFakeBinariesServer().noArtifacts().start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).not.toBe(0);
      expect(harness.cliHome.file('bin', 'sonar-secrets').exists()).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'skips download when sonar-secrets is already installed at the correct version',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('test-token')
        .withProject('my-project')
        .start();
      harness.withAuth(server.baseUrl(), 'test-token');
      harness.state().withSecretsBinaryInstalled();
      const fakeBinariesServer = await harness.newFakeBinariesServer().start();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(0);
      expect(fakeBinariesServer.getRecordedRequests()).toHaveLength(0);
    },
    { timeout: 30000 },
  );
});

// ─── Hook migration scenarios ─────────────────────────────────────────────────

describe('integrate claude — hook migration scenarios', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    await harness.newFakeBinariesServer().start();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  async function setupAndRun(serverUrl: string, token: string): Promise<void> {
    harness.withAuth(serverUrl, token);
    harness.state().withSecretsBinaryInstalled();
    harness.cwd.writeFile(
      'sonar-project.properties',
      [`sonar.host.url=${serverUrl}`, 'sonar.projectKey=my-project'].join('\n'),
    );
    await harness.run('integrate claude --non-interactive');
  }

  it(
    'scenario A: fresh install writes thin launcher scripts',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('p').start();

      await setupAndRun(server.baseUrl(), 'tok');

      const preToolContent = harness.userHome
        .file(
          '.claude',
          'hooks',
          'sonar-secrets',
          'build-scripts',
          hookScriptName('pretool-secrets'),
        )
        .asText();
      const promptContent = harness.userHome
        .file(
          '.claude',
          'hooks',
          'sonar-secrets',
          'build-scripts',
          hookScriptName('prompt-secrets'),
        )
        .asText();
      expect(preToolContent).toContain('sonar hook claude-pre-tool-use');
      expect(preToolContent).not.toContain('sonar analyze');
      expect(promptContent).toContain('sonar hook claude-prompt-submit');
      expect(promptContent).not.toContain('sonar analyze');
    },
    { timeout: 30000 },
  );

  it(
    'scenario B: old fat scripts are overwritten with thin launchers',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('p').start();
      // Simulate old-style scripts that contained embedded business logic
      harness.userHome.writeFile(
        `.claude/hooks/sonar-secrets/build-scripts/${hookScriptName('pretool-secrets')}`,
        '#!/bin/bash\nsonar analyze secrets --file "$INPUT_FILE"\n',
      );
      harness.userHome.writeFile(
        `.claude/hooks/sonar-secrets/build-scripts/${hookScriptName('prompt-secrets')}`,
        '#!/bin/bash\nsonar analyze secrets --stdin\n',
      );

      await setupAndRun(server.baseUrl(), 'tok');

      const preToolContent = harness.userHome
        .file(
          '.claude',
          'hooks',
          'sonar-secrets',
          'build-scripts',
          hookScriptName('pretool-secrets'),
        )
        .asText();
      expect(preToolContent).toContain('sonar hook claude-pre-tool-use');
      expect(preToolContent).not.toContain('sonar analyze');
    },
    { timeout: 30000 },
  );

  it(
    'scenario C: running integrate twice is idempotent — no duplicate hook entries or declarative features',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('p').start();

      await setupAndRun(server.baseUrl(), 'tok');
      await harness.run('integrate claude --non-interactive');

      const settings = harness.userHome.file('.claude', 'settings.json').asJson() as {
        hooks?: Record<string, unknown[]>;
      };
      expect(settings.hooks?.PreToolUse).toHaveLength(1);
      expect(settings.hooks?.UserPromptSubmit).toHaveLength(1);

      // Declarative state must not accumulate duplicate feature entries across re-runs.
      const secretsFeatures =
        getInstalledIntegration(harness, 'claude-code')?.features.filter(
          (feature) => feature.featureId === 'secrets-detection',
        ) ?? [];
      expect(secretsFeatures).toHaveLength(1);
    },
    { timeout: 30000 },
  );

  it(
    'scenario D: unrelated hooks in settings.json are preserved after re-integration',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('p').start();
      harness.userHome.writeFile(
        '.claude/settings.json',
        JSON.stringify({
          hooks: {
            PostToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'echo ran', timeout: 60 }],
              },
            ],
          },
        }),
      );

      await setupAndRun(server.baseUrl(), 'tok');

      const settings = harness.userHome.file('.claude', 'settings.json').asJson() as {
        hooks?: { PostToolUse?: Array<{ matcher: string }> };
      };
      const bashEntry = settings.hooks?.PostToolUse?.find((e) => e.matcher === 'Bash');
      expect(bashEntry).toBeDefined();
    },
    { timeout: 30000 },
  );

  it(
    'scenario E: a prompt-type hook in settings.json does not stop integration and is preserved',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('p').start();
      harness.userHome.writeFile(
        '.claude/settings.json',
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: 'Read',
                hooks: [{ type: 'prompt', prompt: 'Check that this read is safe' }],
              },
              { matcher: 'x' },
            ],
          },
        }),
      );

      await setupAndRun(server.baseUrl(), 'tok');

      const settings = harness.userHome.file('.claude', 'settings.json').asJson() as {
        hooks?: {
          PreToolUse?: Array<{
            matcher?: string;
            hooks?: Array<{ type: string; command?: string }>;
          }>;
        };
      };
      const promptEntry = settings.hooks?.PreToolUse?.find((e) =>
        e.hooks?.some((h) => h.type === 'prompt'),
      );
      const sonarEntry = settings.hooks?.PreToolUse?.find((e) =>
        e.hooks?.some((h) => h.command?.includes('sonar-secrets')),
      );
      expect(promptEntry).toBeDefined();
      expect(sonarEntry).toBeDefined();
      expect(settings.hooks?.PreToolUse).toContainEqual({ matcher: 'x' });
    },
    { timeout: 30000 },
  );

  it(
    'scenario F: a non-list hook event in settings.json stops integration with an error and is not overwritten',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('p').start();
      harness.userHome.writeFile(
        '.claude/settings.json',
        JSON.stringify({ hooks: { PreToolUse: 'x' } }),
      );
      harness.withAuth(server.baseUrl(), 'tok');
      harness.state().withSecretsBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=my-project'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(
        'The "PreToolUse" hooks in the agent settings must be a list',
      );
      const settings = harness.userHome.file('.claude', 'settings.json').asJson() as {
        hooks?: { PreToolUse?: unknown };
      };
      expect(settings.hooks?.PreToolUse).toBe('x');
    },
    { timeout: 30000 },
  );

  it(
    'scenario G: system reset keeps the user prompt-type hook and a non-list event it does not own',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('p').start();
      const promptHook = {
        matcher: 'Read',
        hooks: [{ type: 'prompt', prompt: 'Check that this read is safe' }],
      };
      harness.userHome.writeFile(
        '.claude/settings.json',
        JSON.stringify({
          hooks: { PreToolUse: [promptHook, { matcher: 'x' }], Notification: 'x' },
        }),
      );

      await setupAndRun(server.baseUrl(), 'tok');
      harness.state().withRawState(JSON.stringify(harness.stateJsonFile.asJson()));
      const reset = await harness.run('system reset --force');

      expect(reset.exitCode).toBe(0);
      expect(reset.stdout).toMatch(/Removed \d+ integration target/);
      const settings = harness.userHome.file('.claude', 'settings.json').asJson() as {
        hooks?: { PreToolUse?: unknown[]; Notification?: unknown };
      };
      expect(settings.hooks?.PreToolUse).toContainEqual(promptHook);
      expect(settings.hooks?.PreToolUse).toContainEqual({ matcher: 'x' });
      expect(settings.hooks?.Notification).toBe('x');
    },
    { timeout: 30000 },
  );
});

// ─── Interactive feature selection ────────────────────────────────────────────

describe('integrate claude — interactive feature selection', () => {
  const HTTP_SERVICE_UNAVAILABLE = 503;
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'prompts per feature, installs accepted features, and shows the Vortex promotion when not entitled',
    async () => {
      // On-premise auth with no org and no CAG Hub: Vortex is skipped with the
      // Server unavailable line. Context Augmentation is skipped silently. The
      // Secrets detection and MCP server features each ask.
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const session = harness.runInteractive('integrate claude');
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain('Install secrets detection?');
      expect(output).toContain('Install MCP server?');
      expect(output).not.toContain('Install Vortex?');
      expect(output).toContain('Vortex requires SonarQube Server 2026.5 Enterprise or later.');

      // Accepted features are installed on disk.
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-secrets',
          'build-scripts',
          hookScriptName('pretool-secrets'),
        ),
      ).toBe(true);
      expect(harness.userHome.exists('.claude.json')).toBe(true);

      // Declarative state records only the accepted features.
      expect(findClaudeFeature(harness, 'secrets-detection')).toBeDefined();
      expect(findClaudeFeature(harness, 'mcp-server')).toBeDefined();
      expect(findClaudeFeature(harness, CLAUDE_VORTEX_FEATURE_ID)).toBeUndefined();
    },
    { timeout: 30000 },
  );

  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
  ])(
    'prints a non-interactive hint with --non-interactive, using the CLI subcommand (not the claude-code registry id), only for a detected AI agent without --non-interactive (isAgent=%s, isInteractive=%s, expectedShownPrompt=%s)',
    async (isAgent, isInteractive, expectedShownPrompt) => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const extraEnv: Record<string, string> = isAgent ? { CLAUDECODE: '1' } : {};
      let result: CliResult;
      if (isInteractive) {
        const session = harness.runInteractive('integrate claude', { extraEnv });
        await chooseCustomize(session);
        await session.accept('Install secrets detection?');
        await session.accept('Install MCP server?');
        await skipPluginChange(session);
        result = await session.waitFinish();
      } else {
        result = await harness.run('integrate claude --non-interactive', { extraEnv });
      }

      expect(result.exitCode).toBe(0);
      if (expectedShownPrompt) {
        expectAgentPromptHint(result.stdout, 'sonar integrate claude --non-interactive');
        expect(result.stdout).not.toContain('sonar integrate claude-code');
      } else {
        expectNoAgentPromptHint(result.stdout);
      }
    },
    { timeout: 30000 },
  );

  it(
    'skips a feature when the user declines its prompt',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const session = harness.runInteractive('integrate claude');
      await chooseCustomize(session);
      await session.decline('Install secrets detection?');
      await session.accept('Install MCP server?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      // Hooks were declined: no hook artifacts and no state entry.
      expect(harness.userHome.exists('.claude', 'hooks', 'sonar-secrets')).toBe(false);
      expect(findClaudeFeature(harness, 'secrets-detection')).toBeUndefined();
      // The accepted MCP feature still installs.
      expect(harness.userHome.exists('.claude.json')).toBe(true);
      expect(findClaudeFeature(harness, 'mcp-server')).toBeDefined();
    },
    { timeout: 30000 },
  );

  it(
    'installs the recommended set without per-feature prompts',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const session = harness.runInteractive('integrate claude');
      await session.waitText('How would you like to proceed?');
      session.keyEnter();
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      const output = `${result.stdout}
${result.stderr}`;
      expect(output).toContain('What will be installed');
      expect(output).not.toContain('Install secrets detection?');
      expect(output).not.toContain('Install MCP server?');
      expect(findClaudeFeature(harness, 'secrets-detection')).toBeDefined();
      expect(findClaudeFeature(harness, 'mcp-server')).toBeDefined();
    },
    { timeout: 30000 },
  );

  it(
    'fails when the user declines every feature under Customize',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const session = harness.runInteractive('integrate claude');
      await chooseCustomize(session);
      await session.decline('Install secrets detection?');
      await session.decline('Install MCP server?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(1);
      expect(`${result.stdout}
${result.stderr}`).toContain('No feature selected');
      expect(result.stdout + result.stderr).not.toContain('Press Enter to install');
      expect(findClaudeFeature(harness, 'secrets-detection')).toBeUndefined();
      expect(findClaudeFeature(harness, 'mcp-server')).toBeUndefined();
    },
    { timeout: 30000 },
  );

  it(
    'cancels the installation on Ctrl+C at the mode prompt',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const session = harness.runInteractive('integrate claude');
      await session.waitText('How would you like to proceed?');
      session.keyCtrlC();
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(1);
      expect(`${result.stdout}
${result.stderr}`).toContain('Installation cancelled');
      expect(findClaudeFeature(harness, 'secrets-detection')).toBeUndefined();
    },
    { timeout: 30000 },
  );

  it(
    'cancels the installation instead of hanging when stdin is closed at the mode prompt',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').start();
      harness.withAuth(server.baseUrl(), 'tok');

      const result = await harness.run('integrate claude');

      expect(result.exitCode).toBe(1);
      expect(`${result.stdout}
${result.stderr}`).toContain('Installation cancelled');
    },
    { timeout: 30000 },
  );

  it(
    'asks before installing Vortex when the org is entitled and a project key is known',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('cloud-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .withVortexEntitlement('my-org', 'test-uuid-1234')
        .withProject('my-project')
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, 'cloud-token', 'my-org');
      harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=my-project');

      const session = harness.runInteractive('integrate claude', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
          __SQCLI_DEV_SKIP_CAG: '1',
        },
      });
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install Vortex?');
      await session.accept('Install MCP server?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain('Install Vortex?');

      // Accepting installs the analysis hooks.
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-stop',
          'build-scripts',
          hookScriptName('stop'),
        ),
      ).toBe(true);
      expect(
        harness.userHome.exists(
          '.claude',
          'hooks',
          'sonar-sqaa',
          'build-scripts',
          hookScriptName('posttool-sqaa'),
        ),
      ).toBe(true);
      expect(findClaudeFeature(harness, CLAUDE_VORTEX_FEATURE_ID)).toBeDefined();
    },
    { timeout: 30000 },
  );

  it(
    'warns and skips Vortex when the entitlement check fails',
    async () => {
      // Cloud connection whose org/entitlement lookup errors out: resolveVortexSetup
      // hits the 'check_failed' branch, which warns and skips silently rather than
      // surfacing the promotion.
      const server = await harness
        .newFakeServer()
        .withAuthToken('cloud-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .withOrgsLookupError(HTTP_SERVICE_UNAVAILABLE)
        .withProject('my-project')
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, 'cloud-token', 'my-org');
      harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=my-project');

      // Vortex is skipped without a prompt because entitlement could not be resolved.
      const session = harness.runInteractive('integrate claude', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain('Could not check whether Vortex is available.');
      expect(output).not.toContain('Install Vortex?');
      expect(findClaudeFeature(harness, CLAUDE_VORTEX_FEATURE_ID)).toBeUndefined();
    },
    { timeout: 30000 },
  );
});

// ─── Keep / remove already-installed features on re-run ───────────────────────

describe('integrate claude — keep/remove already-installed features', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  function seedInstalledFeatures(): void {
    harness
      .state()
      .withInstalledIntegrationFeature(
        claudeIntegration,
        'secrets-detection',
        'global',
        harness.userHome.path,
      )
      .withInstalledIntegrationFeature(
        claudeIntegration,
        'mcp-server',
        'global',
        harness.userHome.path,
      );
  }

  it(
    'offers "Keep?" for installed features and uninstalls the one the user declines',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      seedInstalledFeatures();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const session = harness.runInteractive('integrate claude');
      await chooseCustomize(session);
      await session.accept('secrets detection (currently installed)  Keep?');
      await session.decline('MCP server (currently installed)  Keep?');
      await session.accept('Proceed with removal?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain('MCP server (currently installed)  Keep?');
      expect(output).toContain('Proceed with removal?');
      expect(output).toContain('Removing MCP server');
      expect(output).toContain('Removed');

      // MCP server is gone from state; the kept Secrets detection remain.
      expect(findClaudeFeature(harness, 'mcp-server')).toBeUndefined();
      expect(findClaudeFeature(harness, 'secrets-detection')).toBeDefined();
    },
    { timeout: 30000 },
  );

  it(
    'keeps an installed feature untouched when the user declines removal',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      seedInstalledFeatures();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const session = harness.runInteractive('integrate claude');
      await chooseCustomize(session);
      await session.accept('secrets detection (currently installed)  Keep?');
      await session.decline('MCP server (currently installed)  Keep?');
      await session.decline('Proceed with removal?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      // Declining removal leaves the MCP server installed.
      expect(findClaudeFeature(harness, 'mcp-server')).toBeDefined();
    },
    { timeout: 30000 },
  );

  it(
    'keeps the sonar-secrets binary when the removed feature was its last referrer',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      seedInstalledFeatures();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const session = harness.runInteractive('integrate claude');
      await chooseCustomize(session);
      await session.decline('secrets detection (currently installed)  Keep?');
      await session.accept('Proceed with removal?');
      await session.accept('MCP server (currently installed)  Keep?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain('secrets detection (currently installed)  Keep?');
      expect(output).toContain('secrets detection will be removed.');

      // The feature is gone, but the binary and its record survive.
      expect(findClaudeFeature(harness, 'secrets-detection')).toBeUndefined();
      const state = harness.stateJsonFile.asJson();
      expect(
        state.dependencies.installed.find((dep: { id: string }) => dep.id === 'sonar-secrets'),
      ).toBeDefined();
      expect(harness.cliHome.file('bin', buildLocalBinaryName(detectPlatform())).exists()).toBe(
        true,
      );
    },
    { timeout: 30000 },
  );

  it(
    'keeps the sonar-secrets binary when another project still references it',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      seedInstalledFeatures();
      // A second project on this machine also has the secrets hooks installed, so it
      // shares the same sonar-secrets binary.
      harness
        .state()
        .withInstalledIntegrationFeature(
          claudeIntegration,
          'secrets-detection',
          'project',
          `${harness.cwd.path}-other-project`,
        );
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const session = harness.runInteractive('integrate claude');
      await chooseCustomize(session);
      await session.decline('secrets detection (currently installed)  Keep?');
      await session.accept('Proceed with removal?');
      await session.accept('MCP server (currently installed)  Keep?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);

      // This project's feature is removed, but the other project's entry survives, so
      // the binary is neither pruned from state nor deleted from disk.
      const state = harness.stateJsonFile.asJson();
      const claude = state.integrations.installed.find(
        (integration: { integrationId: string }) => integration.integrationId === 'claude-code',
      );
      const remainingSecretsHooks = claude.features.filter(
        (feature: { featureId: string }) => feature.featureId === 'secrets-detection',
      );
      expect(remainingSecretsHooks).toHaveLength(1);
      expect(remainingSecretsHooks[0].targetRoot).toBe(`${harness.cwd.path}-other-project`);
      expect(
        state.dependencies.installed.find((dep: { id: string }) => dep.id === 'sonar-secrets'),
      ).toBeDefined();
      expect(harness.cliHome.file('bin', buildLocalBinaryName(detectPlatform())).exists()).toBe(
        true,
      );
    },
    { timeout: 30000 },
  );

  it(
    'keeps installed features without prompting or removing in non-interactive mode',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      seedInstalledFeatures();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      // Non-interactive runs never offer keep/remove and never uninstall.
      expect(output).not.toContain('Keep?');
      expect(output).not.toContain('will be removed.');
      expect(output).not.toContain('Removing');

      // Both installed features survive untouched.
      expect(findClaudeFeature(harness, 'secrets-detection')).toBeDefined();
      expect(findClaudeFeature(harness, 'mcp-server')).toBeDefined();
    },
    { timeout: 30000 },
  );

  it(
    'keeps every installed feature without Keep? prompts when installing recommended',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      seedInstalledFeatures();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const session = harness.runInteractive('integrate claude');
      await session.waitText('How would you like to proceed?');
      session.keyEnter();
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      expect(`${result.stdout}
${result.stderr}`).not.toContain('Keep?');
      expect(findClaudeFeature(harness, 'secrets-detection')).toBeDefined();
      expect(findClaudeFeature(harness, 'mcp-server')).toBeDefined();
    },
    { timeout: 30000 },
  );

  it(
    'drops the integration entry from state when its last feature is removed',
    async () => {
      const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
      harness.withAuth(server.baseUrl(), 'tok');
      seedInstalledFeatures();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
      );

      const session = harness.runInteractive('integrate claude');
      await chooseCustomize(session);
      await session.decline('secrets detection (currently installed)  Keep?');
      await session.accept('Proceed with removal?');
      await session.decline('MCP server (currently installed)  Keep?');
      await session.accept('Proceed with removal?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);

      // With no features left, the whole claude-code integration entry is pruned,
      // while the sonar-secrets binary and its record stay behind.
      expect(getInstalledIntegration(harness, 'claude-code')).toBeUndefined();
      const state = harness.stateJsonFile.asJson();
      expect(
        state.dependencies.installed.find((dep: { id: string }) => dep.id === 'sonar-secrets'),
      ).toBeDefined();
      expect(harness.cliHome.file('bin', buildLocalBinaryName(detectPlatform())).exists()).toBe(
        true,
      );
    },
    { timeout: 30000 },
  );

  it(
    'declining to keep an installed Vortex removes the whole merged container in one shot',
    async () => {
      harness.state().withContextAugmentationBinaryInstalled();
      const server = await harness
        .newFakeServer()
        .withAuthToken('cloud-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .withVortexEntitlement('my-org', 'test-uuid-1234')
        .withProject('my-project')
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, 'cloud-token', 'my-org');
      harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=my-project');

      const extraEnv = {
        SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
        SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
      };
      const installed = await harness.run('integrate claude --non-interactive', { extraEnv });
      expect(installed.exitCode).toBe(0);
      // The harness rewrites state before each command, so retain the actual installation.
      harness.state().withRawState(harness.stateJsonFile.asText());
      const settingsFile = harness.userHome.file('.claude', 'settings.json');
      const settings = settingsFile.asJson();
      expect(settings.hooks.Stop).toBeDefined();
      const stopScript = harness.userHome.file(
        '.claude',
        'hooks',
        'sonar-stop',
        'build-scripts',
        hookScriptName('stop'),
      );
      expect(stopScript.exists()).toBe(true);
      const userStopHook = { hooks: [{ type: 'command', command: 'echo user-stop' }] };
      settings.hooks.Stop.push(userStopHook);
      harness.userHome.writeFile('.claude/settings.json', JSON.stringify(settings));

      const session = harness.runInteractive('integrate claude', {
        extraEnv,
      });
      await chooseCustomize(session);
      await session.accept('secrets detection (currently installed)  Keep?');
      await session.decline('Vortex (currently installed)  Keep?');
      await session.accept('Proceed with removal?');
      await session.accept('MCP server (currently installed)  Keep?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      // SQAA/CAG's PostToolUse hook shares Vortex's container, so there is
      // exactly one Keep/Remove ask for all of it.
      expect(output).not.toContain('Vortex analysis hook (currently installed)');
      expect(output).toContain('Removing Vortex');
      expect(output).toContain('Removed');

      // The single merged container — and everything nested under it — is gone.
      expect(findClaudeFeature(harness, CLAUDE_VORTEX_FEATURE_ID)).toBeUndefined();
      expect(settingsFile.asJson().hooks.Stop).toEqual([userStopHook]);
      expect(stopScript.exists()).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'declining a first-time Vortex install leaves none of its parts installed',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken('cloud-token')
        .withOrganizations([{ key: 'my-org', name: 'My Org' }])
        .withVortexEntitlement('my-org', 'test-uuid-1234')
        .withProject('my-project')
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, 'cloud-token', 'my-org');
      harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=my-project');

      const session = harness.runInteractive('integrate claude', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.decline('Install Vortex?');
      await session.accept('Install MCP server?');
      await skipPluginChange(session);
      const result = await session.waitFinish();

      expect(result.exitCode).toBe(0);
      // Declining the single ask must not leave any of Vortex's subfeatures
      // (the PostToolUse hook included) installed independently — with one
      // merged container, they can only ever activate together.
      expect(findClaudeFeature(harness, CLAUDE_VORTEX_FEATURE_ID)).toBeUndefined();
      expect(harness.userHome.exists('.claude', 'hooks', 'sonar-sqaa')).toBe(false);
      expect(
        harness.userHome.file('.claude', 'settings.json').asJson().hooks?.PostToolUse,
      ).toBeUndefined();
    },
    { timeout: 30000 },
  );
});

describe('integrate claude — -g/--global (deprecated no-op)', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    await harness.newFakeBinariesServer().start();
    harness.state().withSecretsBinaryInstalled();
    const server = await harness.newFakeServer().withAuthToken('tok').start();
    harness.withAuth(server.baseUrl(), 'tok');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it('documents --global as deprecated in --help', async () => {
    const result = await harness.run('integrate claude --help');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('--project');
    expect(result.stdout).toContain('--global');
    expect(result.stdout).toContain('[DEPRECATED]');
  });

  it('warns that --global is deprecated but still completes the (already global) install', async () => {
    const result = await harness.run('integrate claude --non-interactive --global');

    expect(result.stderr).toContain(
      "'--global' is deprecated since 1.9.0 and will be removed in a future version. Use 'sonar integrate claude' instead.",
    );
    expect(result.exitCode).toBe(0);
  });
});
