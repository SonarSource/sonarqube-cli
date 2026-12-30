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

// Integration tests for `sonar integrate grok-build`.
// PR 1 (CLI-619): covers MCP server setup, scope semantics, idempotency, and
// state recording. Hook and CAG tests are added in subsequent PRs.

import { cpSync, lstatSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { CliState } from '@/core/state/state.ts';

import { VORTEX_PROMOTION_MESSAGE } from '../../../../src/commands/integrate/_common/vortex.ts';
import { ENV_SONAR_USER_HOME } from '../../../../src/core/config-constants.ts';
import {
  expectAgentPromptHint,
  expectNoAgentPromptHint,
} from '../../../_common/agent-hint-assertions.js';
import { POST_UPDATE_TRIGGER_COMMAND } from '../../../_common/isolated-cli-env.js';
import { readCommandEvents, readIntegrationEvents } from '../../../_common/telemetry-helpers.ts';
import {
  type CliResult,
  hookScriptName,
  hookScriptPath,
  normalizePath,
  TestHarness,
} from '../../harness';
import { chooseCustomize } from './integrate-test-helpers';
import { findInstalledFeature, getInstalledIntegration } from './state-helpers';

const MCP_JSON_DIRS = ['.cursor', 'mcp.json'];
const SQAA_RULE_DIRS = ['.cursor', 'rules', 'sonar-agentic-analysis.mdc'];
const HOOK_BUILD_SCRIPT_DIRS = ['.cursor', 'hooks', 'sonar-secrets', 'build-scripts'];
const HOOKS_JSON_DIRS = ['.cursor', 'hooks.json'];
const EDIT_SCRIPT = [
  '.cursor',
  'hooks',
  'sonar-stop',
  'build-scripts',
  hookScriptName('after-file-edit'),
];

interface CursorMcpFile {
  mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>;
}

type CursorHookEntry = { command?: string; matcher?: string };

interface CursorHooksFile {
  version?: number;
  hooks?: {
    beforeSubmitPrompt?: CursorHookEntry[];
    beforeReadFile?: CursorHookEntry[];
    preToolUse?: CursorHookEntry[];
  };
}

describe('integrate grok-build', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
    const server = await harness.newFakeServer().withAuthToken('tok').start();
    harness.withAuth(server.baseUrl(), 'tok');
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it('is listed in sonar integrate --help', async () => {
    const result = await harness.run('integrate --help');
    expect(result.stdout).toContain('grok-build');
    expect(result.stdout).not.toMatch(/\bcursor\b/i);
  });

  it('keeps cursor as a deprecated alias with one warning and its telemetry identity', async () => {
    harness.state().withTelemetryEnabled();

    const result = await harness.run('integrate cursor --non-interactive');

    expect(result.exitCode).toBe(0);
    expect(result.stderr.match(/deprecated/gi)).toHaveLength(1);
    expect(result.stderr).toContain('sonar integrate grok-build');
    expect(harness.userHome.exists(...MCP_JSON_DIRS)).toBe(true);
    expect(readCommandEvents(harness.sonarUserHome.path)).toHaveLength(1);
    expect(readCommandEvents(harness.sonarUserHome.path)[0].event_payload).toMatchObject({
      command: 'integrate',
      subcommand: 'cursor',
    });
    expect(readIntegrationEvents(harness.sonarUserHome.path).length).toBeGreaterThan(0);
    for (const event of readIntegrationEvents(harness.sonarUserHome.path)) {
      expect(event.event_payload).toMatchObject({ integration_id: 'cursor' });
    }
  }, 30000);

  describe('install (global by default)', () => {
    it(
      'writes ~/.cursor/mcp.json with a sonarqube MCP server entry, not to the project directory',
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

        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(harness.cwd.exists(...MCP_JSON_DIRS)).toBe(false);
        expect(harness.userHome.exists(...MCP_JSON_DIRS)).toBe(true);

        const mcp: CursorMcpFile = harness.userHome.file(...MCP_JSON_DIRS).asJson();
        expect(mcp.mcpServers?.sonarqube).toBeDefined();
        expect(mcp.mcpServers?.sonarqube?.command).toBe('sonar');
        expect(mcp.mcpServers?.sonarqube?.args).toContain('mcp');
        expect(mcp.mcpServers?.sonarqube).not.toHaveProperty('env');
      },
      { timeout: 30000 },
    );

    it(
      'forwards SONAR_USER_HOME into the MCP server env and refreshes a prior entry',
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

        const first = await harness.run('integrate grok-build --non-interactive');
        expect(first.exitCode).toBe(0);
        expect(
          (harness.userHome.file(...MCP_JSON_DIRS).asJson() as CursorMcpFile).mcpServers?.sonarqube,
        ).not.toHaveProperty('env');

        // Distinct from $HOME/.sonar. Copy cliHome because harness.run() always
        // writes state there, and the child with a custom home must still find auth.
        const customHome = join(harness.userHome.path, 'custom-sonar');
        cpSync(harness.cliHome.path, join(customHome, 'sonarqube-cli'), { recursive: true });
        const result = await harness.run('integrate grok-build --non-interactive', {
          extraEnv: { [ENV_SONAR_USER_HOME]: customHome },
        });

        expect(result.exitCode).toBe(0);
        const mcp: CursorMcpFile = harness.userHome.file(...MCP_JSON_DIRS).asJson();
        expect(mcp.mcpServers?.sonarqube?.env?.[ENV_SONAR_USER_HOME]).toBe(customHome);
      },
      { timeout: 30000 },
    );

    it(
      'records mcp-server feature in state with global scope',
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

        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(0);

        const integration = getInstalledIntegration(harness, 'cursor');
        expect(integration).toBeDefined();
        expect(integration!.features.map((f) => f.featureId).sort()).toEqual([
          'mcp-server',
          'secrets-detection',
        ]);

        const mcpFeature = findInstalledFeature(harness, 'cursor', 'mcp-server', 'global');
        expect(mcpFeature).toMatchObject({
          scope: 'global',
          resources: [
            {
              id: 'mcp-config',
              resourceType: 'json-patch',
              path: harness.userHome.file(...MCP_JSON_DIRS).path,
            },
          ],
        });
      },
      { timeout: 30000 },
    );

    it(
      'omits the project key from MCP server args even when discovered (global install has no fs mount)',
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

        await harness.run('integrate grok-build --non-interactive');

        const mcp: CursorMcpFile = harness.userHome.file(...MCP_JSON_DIRS).asJson();
        expect(mcp.mcpServers?.sonarqube?.args).toEqual(['run', 'mcp']);
        expect(mcp.mcpServers?.sonarqube?.args).not.toContain('my-project');
      },
      { timeout: 30000 },
    );

    it(
      're-running is idempotent — does not duplicate mcpServers entries',
      async () => {
        await harness.run('integrate grok-build --non-interactive');
        const firstBody = harness.userHome.file(...MCP_JSON_DIRS).asText();

        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(harness.userHome.file(...MCP_JSON_DIRS).asText()).toBe(firstBody);

        const mcp: CursorMcpFile = harness.userHome.file(...MCP_JSON_DIRS).asJson();
        expect(Object.keys(mcp.mcpServers ?? {})).toHaveLength(1);
      },
      { timeout: 30000 },
    );

    it(
      'fails when the existing ~/.cursor/mcp.json contains invalid JSON',
      async () => {
        harness.userHome.writeFile('.cursor/mcp.json', '{ invalid json');

        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(1);
        const output = result.stdout + result.stderr;
        expect(output).toContain('invalid JSON');
      },
      { timeout: 30000 },
    );

    it(
      'emits a warning that cloud agents only pick up project-level hooks',
      async () => {
        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(result.stderr).toContain('cloud');
      },
      { timeout: 30000 },
    );
  });

  describe('secrets scanning hooks', () => {
    it(
      'writes an executable beforeSubmitPrompt script and a hooks.json entry under ~/.cursor/',
      async () => {
        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(0);

        const scriptFile = harness.userHome.file(
          ...HOOK_BUILD_SCRIPT_DIRS,
          hookScriptName('prompt-secrets'),
        );
        expect(scriptFile.exists()).toBe(true);
        expect(scriptFile.isExecutable).toBe(true);
        expect(scriptFile.asText()).toContain('sonar hook cursor-prompt-submit');

        const hooks: CursorHooksFile = harness.userHome.file(...HOOKS_JSON_DIRS).asJson();
        expect(hooks.version).toBe(1);
        const entry = hooks.hooks?.beforeSubmitPrompt?.[0];
        expect(entry?.command).toContain('sonar-secrets');
        expect(entry?.matcher).toBe('UserPromptSubmit');
      },
      { timeout: 30000 },
    );

    it(
      'writes executable beforeReadFile and preToolUse scripts with correct matchers',
      async () => {
        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(0);

        const preReadScript = harness.userHome.file(
          ...HOOK_BUILD_SCRIPT_DIRS,
          hookScriptName('before-read-file-secrets'),
        );
        const preToolScript = harness.userHome.file(
          ...HOOK_BUILD_SCRIPT_DIRS,
          hookScriptName('pre-tool-use-secrets'),
        );
        expect(preReadScript.exists()).toBe(true);
        expect(preReadScript.isExecutable).toBe(true);
        expect(preToolScript.exists()).toBe(true);
        expect(preToolScript.isExecutable).toBe(true);
        expect(preReadScript.asText()).toContain('sonar hook cursor-pre-file-read');
        expect(preToolScript.asText()).toContain('sonar hook cursor-pre-tool-use');

        // A wrong matcher (e.g. "*") is invalid regex and silently disables the hook.
        // beforeReadFile uses Read|TabRead (TabRead covers Tab completion reads).
        // preToolUse uses Read only — TabRead is not a valid preToolUse tool type per Grok Build docs.
        const hooks: CursorHooksFile = harness.userHome.file(...HOOKS_JSON_DIRS).asJson();
        const beforeReadFile = hooks.hooks?.beforeReadFile?.[0];
        const preToolUse = hooks.hooks?.preToolUse?.[0];
        expect(beforeReadFile?.command).toContain('sonar-secrets');
        expect(beforeReadFile?.matcher).toBe('Read|TabRead');
        expect(preToolUse?.command).toContain('sonar-secrets');
        expect(preToolUse?.matcher).toBe('Read');
      },
      { timeout: 30000 },
    );

    it(
      'uses an absolute command path anchored under the home directory',
      async () => {
        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(0);
        expect(
          harness.userHome.exists(...HOOK_BUILD_SCRIPT_DIRS, hookScriptName('prompt-secrets')),
        ).toBe(true);

        const hooks: CursorHooksFile = harness.userHome.file(...HOOKS_JSON_DIRS).asJson();
        const command = hookScriptPath(String(hooks.hooks?.beforeSubmitPrompt?.[0]?.command));
        expect(isAbsolute(command)).toBe(true);
        expect(command.startsWith(normalizePath(harness.userHome.path))).toBe(true);
      },
      { timeout: 30000 },
    );

    it(
      'records the secrets-detection feature and the sonar-secrets dependency in state',
      async () => {
        await harness.run('integrate grok-build --non-interactive');

        const feature = findInstalledFeature(harness, 'cursor', 'secrets-detection', 'global');
        expect(feature).toBeDefined();
        expect(feature?.dependencies?.some((d) => d.id === 'sonar-secrets')).toBe(true);
      },
      { timeout: 30000 },
    );

    it(
      're-running does not duplicate the beforeSubmitPrompt entry',
      async () => {
        await harness.run('integrate grok-build --non-interactive');
        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(0);
        const hooks: CursorHooksFile = harness.userHome.file(...HOOKS_JSON_DIRS).asJson();
        expect(hooks.hooks?.beforeSubmitPrompt).toHaveLength(1);
      },
      { timeout: 30000 },
    );

    it(
      'preserves pre-existing non-Sonar entries in hooks.json across re-install',
      async () => {
        harness.userHome.writeFile(
          '.cursor/hooks.json',
          JSON.stringify({
            version: 1,
            hooks: {
              beforeSubmitPrompt: [{ command: '.cursor/hooks/other-tool/run.sh' }],
            },
          }),
        );

        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(0);
        const hooks: CursorHooksFile = harness.userHome.file(...HOOKS_JSON_DIRS).asJson();
        const commands = hooks.hooks?.beforeSubmitPrompt?.map((entry) => entry.command);
        expect(commands?.some((command) => command?.includes('other-tool'))).toBe(true);
        expect(commands?.some((command) => command?.includes('sonar-secrets'))).toBe(true);
      },
      { timeout: 30000 },
    );

    it(
      'tolerates hand-edited entries whose command is missing or non-string',
      async () => {
        harness.userHome.writeFile(
          '.cursor/hooks.json',
          JSON.stringify({
            version: 1,
            hooks: {
              beforeSubmitPrompt: [{}, { command: 123 }, { command: '.cursor/other/run.sh' }],
            },
          }),
        );

        // The malformed entries must not crash the install (the guard skips them); the sonar
        // hook is still appended alongside the preserved (untouched) entries.
        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(0);
        const hooks: CursorHooksFile = harness.userHome.file(...HOOKS_JSON_DIRS).asJson();
        const commands = hooks.hooks?.beforeSubmitPrompt?.map((entry) => entry.command);
        expect(
          commands?.some(
            (command) => typeof command === 'string' && command.includes('sonar-secrets'),
          ),
        ).toBe(true);
      },
      { timeout: 30000 },
    );

    it(
      'tolerates a hand-edited event value that is not an array',
      async () => {
        harness.userHome.writeFile(
          '.cursor/hooks.json',
          JSON.stringify({
            version: 1,
            // A user hand-edited the event to an object instead of an array.
            hooks: { beforeSubmitPrompt: {} },
          }),
        );

        // A non-array event value must not crash the install; it is treated as empty and the
        // sonar hook is appended as a well-formed array.
        const result = await harness.run('integrate grok-build --non-interactive');

        expect(result.exitCode).toBe(0);
        const hooks: CursorHooksFile = harness.userHome.file(...HOOKS_JSON_DIRS).asJson();
        expect(Array.isArray(hooks.hooks?.beforeSubmitPrompt)).toBe(true);
        const commands = hooks.hooks?.beforeSubmitPrompt?.map((entry) => entry.command);
        expect(
          commands?.some(
            (command) => typeof command === 'string' && command.includes('sonar-secrets'),
          ),
        ).toBe(true);
      },
      { timeout: 30000 },
    );
  });

  describe('Vortex entitlement and completion hooks', () => {
    const TEST_ORG = 'my-org';
    const TEST_PROJECT = 'my-project';

    // Stand up a fake SonarQube Cloud server with Vortex entitlement for the test
    // org, swap the harness auth to a cloud connection, and return env vars that
    // point the CLI's hard-coded SonarCloud URL constants at the fake server.
    async function setupCloudWithEntitlement(
      options: { allowed?: boolean; hasEntitlement?: boolean } = {},
    ): Promise<{ extraEnv: Record<string, string> }> {
      const server = await harness
        .newFakeServer()
        .withAuthToken('cloud-token')
        .withOrganizations([{ key: TEST_ORG, name: 'My Org' }])
        .withVortexEntitlement(TEST_ORG, 'test-uuid-1234', options)
        .withProject(TEST_PROJECT)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, 'cloud-token', TEST_ORG);
      return {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      };
    }

    it(
      'installs a main-agent stop hook and removes the legacy managed rule when entitled',
      async () => {
        harness.state().withContextAugmentationBinaryInstalled();
        const { extraEnv } = await setupCloudWithEntitlement();
        harness.cwd.writeFile('sonar-project.properties', `sonar.projectKey=${TEST_PROJECT}\n`);

        harness.userHome.writeFile(SQAA_RULE_DIRS.join('/'), 'Old DEEP rule');
        const result = await harness.run('integrate grok-build --non-interactive', { extraEnv });

        expect(result.exitCode).toBe(0);
        expect(harness.userHome.exists(...SQAA_RULE_DIRS)).toBe(false);
        const hooks = harness.userHome.file(...HOOKS_JSON_DIRS).asJson();
        expect(hooks.hooks.stop).toEqual([
          expect.objectContaining({
            command: expect.stringContaining('sonar-stop'),
            failClosed: false,
          }),
        ]);
        const script = harness.userHome.file(
          '.cursor',
          'hooks',
          'sonar-stop',
          'build-scripts',
          hookScriptName('stop'),
        );
        expect(script.isExecutable).toBe(true);
        expect(script.asText()).toContain('sonar hook agent-stop --agent cursor');
        expect(hooks.hooks.afterFileEdit).toEqual([
          expect.objectContaining({
            command: expect.stringContaining('after-file-edit'),
            failClosed: false,
          }),
        ]);
        const edit = harness.userHome.file(...EDIT_SCRIPT);
        expect(edit.isExecutable).toBe(true);
        expect(edit.asText()).toContain('sonar hook cursor-after-file-edit');

        expect(findInstalledFeature(harness, 'cursor', 'vortex', 'global')).toBeDefined();
      },
      { timeout: 30000 },
    );

    it.each([
      [true, true, true],
      [true, false, false],
      [false, true, false],
      [false, false, false],
    ])(
      'prints a non-interactive hint only for a detected AI agent without --non-interactive (isAgent=%s, isInteractive=%s, expectedShownPrompt=%s)',
      async (isAgent, isInteractive, expectedShownPrompt) => {
        const { extraEnv } = await setupCloudWithEntitlement();
        harness.cwd.writeFile('sonar-project.properties', `sonar.projectKey=${TEST_PROJECT}\n`);

        const runEnv = {
          ...extraEnv,
          __SQCLI_DEV_SKIP_CAG: '1',
          ...(isAgent ? { CURSOR_AGENT: '1' } : {}),
        };
        let result: CliResult;
        if (isInteractive) {
          const session = harness.runInteractive('integrate grok-build', {
            extraEnv: runEnv,
          });
          await chooseCustomize(session);
          await session.accept('Install secrets detection?');
          await session.accept('Install Vortex?');
          await session.accept('Install MCP server?');
          result = await session.waitFinish();
        } else {
          result = await harness.run('integrate grok-build --non-interactive', {
            extraEnv: runEnv,
          });
        }

        expect(result.exitCode).toBe(0);
        if (expectedShownPrompt) {
          expectAgentPromptHint(result.stdout, 'sonar integrate grok-build --non-interactive');
        } else {
          expectNoAgentPromptHint(result.stdout);
        }
      },
      { timeout: 30000 },
    );

    it(
      'skips Vortex and shows the promotion message when the org is not entitled',
      async () => {
        const { extraEnv } = await setupCloudWithEntitlement({
          allowed: false,
          hasEntitlement: false,
        });
        harness.cwd.writeFile('sonar-project.properties', `sonar.projectKey=${TEST_PROJECT}\n`);

        const result = await harness.run('integrate grok-build --non-interactive', { extraEnv });

        expect(result.exitCode).toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain(VORTEX_PROMOTION_MESSAGE);
        expect(findInstalledFeature(harness, 'cursor', 'vortex')).toBeUndefined();
      },
      { timeout: 30000 },
    );

    it(
      're-running is idempotent — stop hook configuration is unchanged',
      async () => {
        harness.state().withContextAugmentationBinaryInstalled();
        const { extraEnv } = await setupCloudWithEntitlement();
        harness.cwd.writeFile('sonar-project.properties', `sonar.projectKey=${TEST_PROJECT}\n`);

        await harness.run('integrate grok-build --non-interactive', { extraEnv });
        const firstBody = harness.userHome.file(...HOOKS_JSON_DIRS).asText();

        const result = await harness.run('integrate grok-build --non-interactive', { extraEnv });

        expect(result.exitCode).toBe(0);
        expect(harness.userHome.file(...HOOKS_JSON_DIRS).asText()).toBe(firstBody);
      },
      { timeout: 30000 },
    );

    it('preserves an existing user script at the edit hook path', async () => {
      harness.state().withContextAugmentationBinaryInstalled();
      const { extraEnv } = await setupCloudWithEntitlement();
      harness.userHome.writeFile(EDIT_SCRIPT.join('/'), 'my-formatter');
      const result = await harness.run('integrate grok-build --non-interactive', { extraEnv });
      expect(result.stdout + result.stderr).toContain('afterFileEdit hook script already exists');
      expect(harness.userHome.file(...EDIT_SCRIPT).asText()).toBe('my-formatter');
    }, 30000);

    it.skipIf(process.platform === 'win32')(
      'refuses a symlink at the edit script without blocking removal of the other hooks',
      async () => {
        harness.state().withContextAugmentationBinaryInstalled();
        const { extraEnv } = await setupCloudWithEntitlement();
        const install = () => harness.run('integrate grok-build --non-interactive', { extraEnv });
        expect((await install()).exitCode).toBe(0);
        const installed = harness.stateJsonFile.asText();
        const script = harness.userHome.file(...EDIT_SCRIPT).path;
        unlinkSync(script);
        const content = '# sonar hook cursor-after-file-edit';
        harness.cwd.writeFile('original', content);
        const original = harness.cwd.file('original');
        symlinkSync(original.path, script);
        const result = await install();
        expect(result.stdout + result.stderr).toContain('through a symlink');
        harness.state().withRawState(installed);
        expect((await harness.run('system reset --force')).exitCode).toBe(0);
        expect(harness.userHome.exists(...HOOKS_JSON_DIRS)).toBe(false);
        expect(lstatSync(script).isSymbolicLink()).toBe(true);
        expect(original.asText()).toBe(content);
      },
      30000,
    );

    it('adds edit tracking to an existing Vortex installation while preserving user hooks', async () => {
      harness.state().withContextAugmentationBinaryInstalled();
      const { extraEnv } = await setupCloudWithEntitlement();
      const installed = await harness.run('integrate grok-build --non-interactive', { extraEnv });
      expect(installed.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      state.config.cliVersion = '1.14.0';
      const completion = state.integrations.installed
        .flatMap((i) => i.features)
        .flatMap((f) => f.subfeatures ?? [])
        .find((f) => f.featureId === 'completion-analysis-hook')!;
      completion.resources = completion.resources!.filter((r) => !r.id.includes('after-file-edit'));
      harness.state().withRawState(JSON.stringify(state));
      unlinkSync(harness.userHome.file(...EDIT_SCRIPT).path);
      const settings = harness.userHome.file(...HOOKS_JSON_DIRS);
      const document = settings.asJson();
      const userHook = { command: 'my-formatter' };
      document.hooks.afterFileEdit = [userHook];
      harness.userHome.writeFile(HOOKS_JSON_DIRS.join('/'), JSON.stringify(document));
      expect((await harness.run(POST_UPDATE_TRIGGER_COMMAND, { extraEnv })).exitCode).toBe(0);
      expect(settings.asJson().hooks.stop).toEqual(document.hooks.stop);
      expect(settings.asJson().hooks.afterFileEdit).toEqual([
        userHook,
        expect.objectContaining({ command: expect.stringContaining('after-file-edit') }),
      ]);
      expect(harness.userHome.file(...EDIT_SCRIPT).isExecutable).toBe(true);
    }, 30000);

    it(
      'system reset removes only the managed completion hooks and scripts',
      async () => {
        harness.state().withContextAugmentationBinaryInstalled();
        const { extraEnv } = await setupCloudWithEntitlement();
        harness.cwd.writeFile('sonar-project.properties', `sonar.projectKey=${TEST_PROJECT}\n`);

        const userHooks = {
          afterFileEdit: [{ command: 'my-sonar-stop-formatter' }],
          stop: [{ command: 'my-sonar-stop-notifier' }],
        };
        harness.userHome.writeFile(
          HOOKS_JSON_DIRS.join('/'),
          JSON.stringify({ version: 1, hooks: userHooks }),
        );
        const integrateResult = await harness.run('integrate grok-build --non-interactive', {
          extraEnv,
        });
        expect(integrateResult.exitCode).toBe(0);
        expect(harness.userHome.file(...HOOKS_JSON_DIRS).asJson().hooks.stop).toHaveLength(2);

        // Preserve the post-integrate state so reset sees the installed features.
        const stateAfterIntegrate = readFileSync(harness.stateJsonFile.path, 'utf-8');
        harness.state().withRawState(stateAfterIntegrate);

        const result = await harness.run('system reset --force');

        expect(result.exitCode).toBe(0);
        expect(
          harness.userHome.exists(
            '.cursor',
            'hooks',
            'sonar-stop',
            'build-scripts',
            hookScriptName('stop'),
          ),
        ).toBe(false);
        expect(harness.userHome.exists(...EDIT_SCRIPT)).toBe(false);
        expect(harness.userHome.file(...HOOKS_JSON_DIRS).asJson().hooks).toEqual(userHooks);
      },
      { timeout: 30000 },
    );
  });

  describe('-g/--global (deprecated no-op)', () => {
    it('documents --global as deprecated in --help', async () => {
      const result = await harness.run('integrate grok-build --help');

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('--project');
      expect(result.stdout).toContain('--global');
      expect(result.stdout).toContain('[DEPRECATED]');
    });

    it('warns that --global is deprecated but still completes the (already global) install', async () => {
      const result = await harness.run('integrate grok-build --non-interactive --global');

      expect(result.stderr).toContain(
        "'--global' is deprecated since 1.9.0 and will be removed in a future version. Use 'sonar integrate grok-build' instead.",
      );
      expect(result.exitCode).toBe(0);
    });
  });
});
