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

import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { CliState } from '@/core/state/state.ts';

import { POST_UPDATE_TRIGGER_COMMAND } from '../../../_common/isolated-cli-env.js';
import { normalizePath, TestHarness } from '../../harness';
import { chooseCustomize, skipPluginChange } from './integrate-test-helpers';

const VORTEX_ORG = 'denis-troller-sonar';

async function setupVortexServer(harness: TestHarness): Promise<string> {
  const server = await harness
    .newFakeServer()
    .withAuthToken('cloud-token')
    .withOrganizations([{ key: VORTEX_ORG, name: 'Test org' }])
    .withVortexEntitlement(VORTEX_ORG, 'test-uuid')
    .withProject('proj')
    .start();
  harness.withAuth(server.baseUrl(), 'cloud-token', VORTEX_ORG);
  harness.state().withContextAugmentationBinaryInstalled();
  return server.baseUrl();
}

describe('relocated agent configuration', () => {
  let harness: TestHarness;
  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
    const server = await harness.newFakeServer().withAuthToken('tok').withProject('proj').start();
    harness.withAuth(server.baseUrl(), 'tok');
  }, 30000);
  afterEach(async () => {
    await harness.dispose();
  }, 30000);

  it(
    'keeps relocated Claude Vortex scripts and commands together during update',
    async () => {
      const serverUrl = await setupVortexServer(harness);
      harness.withExtraEnv({
        CLAUDE_CONFIG_DIR: join(harness.userHome.path, 'claude vortex'),
        SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
        SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
      });
      harness.userHome.writeFile(
        '.claude/skills/sonar-context-augmentation/SKILL.md',
        'legacy managed skill',
      );
      harness.userHome.writeFile(
        '.claude/CLAUDE.md',
        'User instructions\n<!-- sonar:begin:sonarqube-agentic-analysis-protocol -->\nlegacy managed instructions\n<!-- sonar:end:sonarqube-agentic-analysis-protocol -->\n',
      );
      const install = await harness.run('integrate claude --non-interactive');
      expect(install.exitCode).toBe(0);
      expect(harness.userHome.exists('.claude/skills/sonar-context-augmentation/SKILL.md')).toBe(
        false,
      );
      expect(harness.userHome.file('.claude', 'CLAUDE.md').asText().trim()).toBe(
        'User instructions',
      );
      expect(
        harness.userHome.exists('claude vortex/skills/sonar-context-augmentation/SKILL.md'),
      ).toBe(false);
      const original = harness.userHome.file('claude vortex', 'settings.json').asText();
      for (const event of ['Stop', 'PostToolUse', 'SessionStart', 'PostToolUseFailure']) {
        expect(original).toContain(event);
      }
      const state = harness.stateJsonFile.asJson() as CliState;
      state.config.cliVersion = '1.14.0';
      for (const integration of state.integrations.installed) {
        for (const feature of integration.features) {
          delete feature.attrs?.claudeConfigDir;
          delete feature.attrs?.claudeMcpFile;
        }
      }
      harness.state().withRawState(JSON.stringify(state));
      harness.userHome.writeFile('claude vortex/settings.json', '{}');
      harness.userHome.writeFile(
        'claude vortex/skills/sonar-context-augmentation/SKILL.md',
        'legacy managed skill',
      );
      harness.withExtraEnv({ CLAUDE_CONFIG_DIR: '' });
      const update = await harness.run(POST_UPDATE_TRIGGER_COMMAND);
      expect(update.exitCode).toBe(0);
      expect(harness.userHome.file('claude vortex', 'settings.json').asText()).toBe(original);
      expect(
        harness.userHome.exists('claude vortex/skills/sonar-context-augmentation/SKILL.md'),
      ).toBe(false);
      harness.userHome.writeFile(
        'claude vortex/skills/sonar-context-augmentation/SKILL.md',
        'legacy managed skill',
      );
      harness.userHome.writeFile(
        'other claude/skills/sonar-context-augmentation/SKILL.md',
        'keep other profile skill',
      );
      harness.userHome.writeFile(
        'other claude/CLAUDE.md',
        'Other user\n<!-- sonar:begin:sonarqube-agentic-analysis-protocol -->\nother managed instructions\n<!-- sonar:end:sonarqube-agentic-analysis-protocol -->\n',
      );
      harness.withExtraEnv({
        CLAUDE_CONFIG_DIR: join(harness.userHome.path, 'other claude'),
      });
      const reset = await harness.run('system reset --force');
      expect(reset.exitCode).toBe(0);
      expect(
        harness.userHome.exists('claude vortex/skills/sonar-context-augmentation/SKILL.md'),
      ).toBe(false);
      expect(harness.userHome.exists('claude vortex/settings.json')).toBe(false);
      expect(
        harness.userHome.exists('other claude/skills/sonar-context-augmentation/SKILL.md'),
      ).toBe(true);
      expect(harness.userHome.file('other claude', 'CLAUDE.md').asText()).toContain(
        'other managed instructions',
      );
    },
    { timeout: 60000 },
  );

  it(
    'does not abbreviate a path whose directory only starts with the home path',
    async () => {
      harness.withExtraEnv({ CLAUDE_CONFIG_DIR: join(harness.userHome.path, 'config') });
      expect((await harness.run('integrate claude --non-interactive')).exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      const path = `${harness.userHome.path}-claude/settings.json`;
      for (const integration of state.integrations.installed) {
        for (const feature of integration.features) {
          for (const resource of feature.resources) resource.path = path;
        }
      }
      harness.state().withRawState(JSON.stringify(state));
      const status = await harness.run('system status --format json');
      expect(status.exitCode).toBe(0);
      expect(JSON.parse(status.stdout).integrations[0].path).toBe(path);
    },
    { timeout: 30000 },
  );

  it(
    'warns about legacy Claude architecture skills in both global locations',
    async () => {
      harness.withExtraEnv({ CLAUDE_CONFIG_DIR: join(harness.userHome.path, 'custom claude') });
      for (const directory of ['.claude', 'custom claude']) {
        harness.userHome.writeFile(
          `${directory}/skills/sonar-architecture/SKILL.md`,
          '<!-- sonar:architecture-skill -->',
        );
      }
      const result = await harness.run('architecture install-skill --global');
      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).toContain(
        join(harness.userHome.path, '.claude', 'skills'),
      );
      expect(result.stdout + result.stderr).toContain(
        join(harness.userHome.path, 'custom claude', 'skills'),
      );
    },
    { timeout: 30000 },
  );

  it(
    'warns when CLAUDE_CONFIG_DIR points to a file instead of a directory',
    async () => {
      harness.userHome.writeFile('not-a-dir', 'plain file');
      harness.withExtraEnv({ CLAUDE_CONFIG_DIR: join(harness.userHome.path, 'not-a-dir') });
      const result = await harness.run('integrate claude --non-interactive');
      expect(result.stderr).toContain('CLAUDE_CONFIG_DIR points to a file instead of a directory');
    },
    { timeout: 30000 },
  );

  it(
    'installs Pi assets under home for a tilde override without a literal-tilde warning',
    async () => {
      harness.withExtraEnv({ PI_CODING_AGENT_DIR: '~/custom pi' });
      const result = await harness.run('integrate pi --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('literal "~"');
      expect(harness.userHome.exists('custom pi/extensions/sonar-secrets.ts')).toBe(true);
      expect(harness.userHome.exists('custom pi/mcp.json')).toBe(true);
      expect(harness.cwd.exists('~/custom pi/mcp.json')).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'relocates Codex hooks, config.toml, AGENTS.md cleanup, status, update, and reset via CODEX_HOME',
    async () => {
      const serverUrl = await setupVortexServer(harness);
      const customDir = join(harness.userHome.path, 'custom codex');
      harness.withExtraEnv({
        CODEX_HOME: customDir,
        SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
        SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
      });
      harness.userHome.writeFile(
        'custom codex/AGENTS.md',
        'User rules\n<!-- sonar:begin:codex-secrets-on-read -->\nlegacy secrets\n<!-- sonar:end:codex-secrets-on-read -->\n<!-- sonar:begin:sonarqube-agentic-analysis-protocol -->\nlegacy sqaa\n<!-- sonar:end:sonarqube-agentic-analysis-protocol -->\n',
      );
      harness.userHome.writeFile(
        '.codex/AGENTS.md',
        'Default rules\n<!-- sonar:begin:codex-secrets-on-read -->\nkeep untouched\n<!-- sonar:end:codex-secrets-on-read -->\n',
      );
      harness.userHome.writeFile(
        '.agents/skills/sonar-context-augmentation/SKILL.md',
        'legacy cross-tool skill',
      );

      const install = await harness.run('integrate codex --non-interactive');
      expect(install.exitCode).toBe(0);
      expect(harness.userHome.exists('custom codex/hooks.json')).toBe(true);
      expect(harness.userHome.exists('custom codex/config.toml')).toBe(true);
      expect(harness.userHome.exists('.codex/hooks.json')).toBe(false);
      expect(harness.userHome.exists('.codex/config.toml')).toBe(false);
      expect(harness.userHome.file('custom codex', 'AGENTS.md').asText().trim()).toBe('User rules');
      expect(harness.userHome.file('.codex', 'AGENTS.md').asText()).toContain('keep untouched');
      expect(harness.userHome.exists('.agents/skills/sonar-context-augmentation/SKILL.md')).toBe(
        false,
      );

      const hooksJson = harness.userHome.file('custom codex', 'hooks.json').asText();
      const quotedPrefix = process.platform === 'win32' ? '"' : "'";
      expect(normalizePath(hooksJson)).toContain(
        `${quotedPrefix}${normalizePath(customDir)}/hooks/`,
      );
      expect(hooksJson).not.toContain('.codex/hooks');
      for (const event of ['Stop', 'PostToolUse', 'SessionStart', 'UserPromptSubmit']) {
        expect(hooksJson).toContain(event);
      }

      harness.state().withRawState(harness.stateJsonFile.asText());
      const status = await harness.run('system status --format json');
      expect(status.exitCode).toBe(0);
      const statusJson = JSON.parse(status.stdout) as {
        integrations: Array<{ id: string; path?: string; mcp?: { valid: boolean } }>;
      };
      const codexEntry = statusJson.integrations.find((entry) => entry.id === 'codex');
      expect(codexEntry?.path).toContain('custom codex');
      expect(codexEntry?.mcp?.valid).toBe(true);

      // Strip codexConfigDir attr so post-update reconcile exercises recordedResources fallback
      const state = harness.stateJsonFile.asJson() as CliState;
      state.config.cliVersion = '1.14.0';
      for (const integration of state.integrations.installed) {
        for (const feature of integration.features) {
          delete feature.attrs?.codexConfigDir;
        }
      }
      harness.state().withRawState(JSON.stringify(state));
      harness.userHome.writeFile('custom codex/hooks.json', '{}');
      harness.userHome.writeFile('other codex/hooks.json', '{"hooks":{}}');
      harness.withExtraEnv({
        CODEX_HOME: join(harness.userHome.path, 'other codex'),
      });
      const update = await harness.run(POST_UPDATE_TRIGGER_COMMAND);
      expect(update.exitCode).toBe(0);
      expect(harness.userHome.file('custom codex', 'hooks.json').asText()).toBe(hooksJson);
      expect(harness.userHome.file('other codex', 'hooks.json').asText()).toBe('{"hooks":{}}');

      const reset = await harness.run('system reset --force');
      expect(reset.exitCode).toBe(0);
      expect(harness.userHome.exists('custom codex/hooks.json')).toBe(false);
      expect(harness.userHome.exists('custom codex/config.toml')).toBe(false);
      expect(harness.userHome.file('other codex', 'hooks.json').asText()).toBe('{"hooks":{}}');
    },
    { timeout: 60000 },
  );

  it(
    'detects codex through its relocated CODEX_HOME directory',
    async () => {
      const configPath = join(harness.userHome.path, 'custom codex');
      mkdirSync(configPath, { recursive: true });
      harness.withExtraEnv({ CODEX_HOME: configPath });
      const session = harness.runInteractive('integrate');
      await session.waitText('Detected agents on your machine: Codex');
      session.keyCtrlC();
      const result = await session.waitFinish();
      expect(result.stdout).toContain('Detected agents on your machine:');
    },
    { timeout: 30000 },
  );

  it(
    'relocates Copilot hooks, mcp-config.json, instructions cleanup, status, update, and reset via COPILOT_HOME',
    async () => {
      const serverUrl = await setupVortexServer(harness);
      const customDir = join(harness.userHome.path, 'custom copilot');
      harness.withExtraEnv({
        COPILOT_HOME: customDir,
        SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
        SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
      });
      harness.userHome.writeFile(
        'custom copilot/instructions/sonarqube.instructions.md',
        'User instructions\n<!-- sonar:begin:copilot-prompt-secrets -->\nlegacy prompt\n<!-- sonar:end:copilot-prompt-secrets -->\n<!-- sonar:begin:sonarqube-agentic-analysis-protocol -->\nlegacy sqaa\n<!-- sonar:end:sonarqube-agentic-analysis-protocol -->\n',
      );
      harness.userHome.writeFile(
        '.copilot/instructions/sonarqube.instructions.md',
        'Default instructions\n<!-- sonar:begin:copilot-prompt-secrets -->\nkeep untouched\n<!-- sonar:end:copilot-prompt-secrets -->\n',
      );
      harness.userHome.writeFile(
        '.github/skills/sonar-context-augmentation/SKILL.md',
        'legacy github skill',
      );

      const install = await harness.run('integrate copilot --non-interactive');
      expect(install.exitCode).toBe(0);
      expect(harness.userHome.exists('custom copilot/hooks/hooks.json')).toBe(true);
      expect(harness.userHome.exists('custom copilot/mcp-config.json')).toBe(true);
      expect(harness.userHome.exists('.copilot/hooks/hooks.json')).toBe(false);
      expect(harness.userHome.exists('.copilot/mcp-config.json')).toBe(false);
      expect(
        harness.userHome
          .file('custom copilot', 'instructions', 'sonarqube.instructions.md')
          .asText()
          .trim(),
      ).toBe('User instructions');
      expect(
        harness.userHome.file('.copilot', 'instructions', 'sonarqube.instructions.md').asText(),
      ).toContain('keep untouched');
      expect(harness.userHome.exists('.github/skills/sonar-context-augmentation/SKILL.md')).toBe(
        false,
      );

      const hooksJson = harness.userHome.file('custom copilot', 'hooks', 'hooks.json').asText();
      expect(normalizePath(hooksJson)).toContain(`'${normalizePath(customDir)}/hooks/`);
      expect(hooksJson).not.toContain('.copilot/hooks');
      for (const event of ['agentStop', 'sessionStart', 'preToolUse', 'userPromptTransformed']) {
        expect(hooksJson).toContain(event);
      }

      harness.state().withRawState(harness.stateJsonFile.asText());
      const status = await harness.run('system status --format json');
      expect(status.exitCode).toBe(0);
      const statusJson = JSON.parse(status.stdout) as {
        integrations: Array<{ id: string; path?: string; mcp?: { valid: boolean } }>;
      };
      const copilotEntry = statusJson.integrations.find((entry) => entry.id === 'copilot-cli');
      expect(copilotEntry?.path).toContain('custom copilot');
      expect(copilotEntry?.mcp?.valid).toBe(true);

      // Strip copilotConfigDir attr so post-update reconcile exercises recordedResources fallback
      const state = harness.stateJsonFile.asJson() as CliState;
      state.config.cliVersion = '1.14.0';
      for (const integration of state.integrations.installed) {
        for (const feature of integration.features) {
          delete feature.attrs?.copilotConfigDir;
        }
      }
      harness.state().withRawState(JSON.stringify(state));
      harness.userHome.writeFile('custom copilot/hooks/hooks.json', '{"version":1,"hooks":{}}');
      harness.userHome.writeFile('other copilot/hooks/hooks.json', '{"version":1,"hooks":{}}');
      harness.withExtraEnv({
        COPILOT_HOME: join(harness.userHome.path, 'other copilot'),
      });
      const update = await harness.run(POST_UPDATE_TRIGGER_COMMAND);
      expect(update.exitCode).toBe(0);
      expect(harness.userHome.file('custom copilot', 'hooks', 'hooks.json').asText()).toBe(
        hooksJson,
      );
      expect(harness.userHome.file('other copilot', 'hooks', 'hooks.json').asText()).toBe(
        '{"version":1,"hooks":{}}',
      );

      // Reset removes the originally installed profile and leaves the active COPILOT_HOME untouched
      const reset = await harness.run('system reset --force');
      expect(reset.exitCode).toBe(0);
      expect(harness.userHome.exists('custom copilot/hooks/hooks.json')).toBe(false);
      expect(harness.userHome.exists('custom copilot/mcp-config.json')).toBe(false);
      expect(harness.userHome.file('other copilot', 'hooks', 'hooks.json').asText()).toBe(
        '{"version":1,"hooks":{}}',
      );
    },
    { timeout: 60000 },
  );

  it(
    'detects copilot through its relocated COPILOT_HOME directory',
    async () => {
      const configPath = join(harness.userHome.path, 'custom copilot');
      mkdirSync(configPath, { recursive: true });
      harness.withExtraEnv({ COPILOT_HOME: configPath });
      const session = harness.runInteractive('integrate');
      await session.waitText('Detected agents on your machine: Copilot');
      session.keyCtrlC();
      const result = await session.waitFinish();
      expect(result.stdout).toContain('Detected agents on your machine:');
    },
    { timeout: 30000 },
  );

  it(
    'relocates OpenCode plugins, skills, AGENTS.md cleanup, and custom OPENCODE_CONFIG MCP file with status, update, and reset',
    async () => {
      const serverUrl = await setupVortexServer(harness);
      const customDir = join(harness.userHome.path, 'custom opencode');
      const customConfig = join(harness.userHome.path, 'custom files', 'my-opencode.json');
      harness.withExtraEnv({
        OPENCODE_CONFIG_DIR: customDir,
        OPENCODE_CONFIG: customConfig,
        SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
        SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
      });
      harness.userHome.writeFile(
        'custom opencode/AGENTS.md',
        'User guidance\n<!-- sonar:begin:sonarqube-agentic-analysis-protocol -->\nlegacy sqaa\n<!-- sonar:end:sonarqube-agentic-analysis-protocol -->\n',
      );
      harness.userHome.writeFile(
        '.config/opencode/AGENTS.md',
        'Default guidance\n<!-- sonar:begin:sonarqube-agentic-analysis-protocol -->\nkeep untouched\n<!-- sonar:end:sonarqube-agentic-analysis-protocol -->\n',
      );

      const install = await harness.run('integrate opencode --non-interactive');
      expect(install.exitCode).toBe(0);
      expect(harness.userHome.exists('custom opencode/plugins/sonar-secrets.ts')).toBe(true);
      expect(harness.userHome.exists('custom opencode/plugins/sonar-sqaa.ts')).toBe(true);
      expect(
        harness.userHome.exists('custom opencode/skills/sonar-context-augmentation/SKILL.md'),
      ).toBe(true);
      expect(harness.userHome.exists('custom files/my-opencode.json')).toBe(true);
      expect(harness.userHome.exists('custom opencode/opencode.json')).toBe(false);
      expect(harness.userHome.exists('.config/opencode/plugins/sonar-secrets.ts')).toBe(false);
      expect(harness.userHome.exists('.config/opencode/opencode.json')).toBe(false);
      const agentsMd = harness.userHome.file('custom opencode', 'AGENTS.md').asText();
      expect(agentsMd).toContain('User guidance');
      expect(agentsMd).not.toContain('legacy sqaa');
      expect(agentsMd).toContain('sonar-context-augmentation-protocol');
      expect(harness.userHome.file('.config', 'opencode', 'AGENTS.md').asText()).toContain(
        'keep untouched',
      );

      // status recognizes custom OPENCODE_CONFIG filename via integrationId ('opencode')
      harness.state().withRawState(harness.stateJsonFile.asText());
      const status = await harness.run('system status --format json');
      expect(status.exitCode).toBe(0);
      const statusJson = JSON.parse(status.stdout) as {
        integrations: Array<{
          id: string;
          path?: string;
          mcp?: { configured: boolean; valid: boolean };
        }>;
      };
      const ocEntry = statusJson.integrations.find((entry) => entry.id === 'opencode');
      expect(ocEntry?.path).toContain('custom opencode');
      expect(ocEntry?.mcp).toEqual({ configured: true, valid: true });

      // Strip OpenCode attrs so post-update reconcile exercises recordedResources fallback
      const state = harness.stateJsonFile.asJson() as CliState;
      state.config.cliVersion = '1.14.0';
      for (const integration of state.integrations.installed) {
        for (const feature of integration.features) {
          delete feature.attrs?.openCodeConfigDir;
          delete feature.attrs?.openCodeMcpFile;
        }
      }
      harness.state().withRawState(JSON.stringify(state));
      rmSync(join(customDir, 'plugins', 'sonar-secrets.ts'));
      harness.userHome.writeFile('other opencode/plugins/sonar-secrets.ts', '// other profile');
      harness.withExtraEnv({
        OPENCODE_CONFIG_DIR: join(harness.userHome.path, 'other opencode'),
        OPENCODE_CONFIG: join(harness.userHome.path, 'other files', 'other.json'),
      });
      const update = await harness.run(POST_UPDATE_TRIGGER_COMMAND);
      expect(update.exitCode).toBe(0);
      expect(harness.userHome.exists('custom opencode/plugins/sonar-secrets.ts')).toBe(true);
      expect(harness.userHome.exists('other files/other.json')).toBe(false);
      expect(harness.userHome.file('other opencode', 'plugins', 'sonar-secrets.ts').asText()).toBe(
        '// other profile',
      );

      // Reset removes originally installed files and leaves active env locations untouched
      const reset = await harness.run('system reset --force');
      expect(reset.exitCode).toBe(0);
      expect(harness.userHome.exists('custom opencode/plugins/sonar-secrets.ts')).toBe(false);
      expect(harness.userHome.exists('custom files/my-opencode.json')).toBe(false);
      expect(harness.userHome.file('custom opencode', 'AGENTS.md').asText().trim()).toBe(
        'User guidance',
      );
      expect(harness.userHome.file('other opencode', 'plugins', 'sonar-secrets.ts').asText()).toBe(
        '// other profile',
      );
    },
    { timeout: 60000 },
  );

  it(
    'detects opencode through its relocated OPENCODE_CONFIG_DIR directory',
    async () => {
      const configPath = join(harness.userHome.path, 'custom opencode');
      mkdirSync(configPath, { recursive: true });
      harness.withExtraEnv({ OPENCODE_CONFIG_DIR: configPath });
      const session = harness.runInteractive('integrate');
      await session.waitText('Detected agents on your machine: OpenCode');
      session.keyCtrlC();
      const result = await session.waitFinish();
      expect(result.stdout).toContain('Detected agents on your machine:');
    },
    { timeout: 30000 },
  );

  for (const agent of ['claude', 'pi'] as const) {
    const variable = agent === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'PI_CODING_AGENT_DIR';
    const configDir = `custom ${agent}`;
    const asset = agent === 'claude' ? 'settings.json' : 'extensions/sonar-secrets.ts';
    const mcp = agent === 'claude' ? '.claude.json' : 'mcp.json';

    it(
      `detects ${agent} through its relocated configuration directory`,
      async () => {
        const configPath = join(harness.userHome.path, configDir);
        mkdirSync(configPath, { recursive: true });
        harness.withExtraEnv({ [variable]: configPath });
        const session = harness.runInteractive('integrate');
        await session.waitText(
          `Detected agents on your machine: ${agent === 'claude' ? 'Claude Code' : 'Pi'}`,
        );
        session.keyCtrlC();
        const result = await session.waitFinish();
        expect(result.stdout).toContain('Detected agents on your machine:');
      },
      { timeout: 30000 },
    );

    it(
      `updates a pre-override ${agent} installation without relocating recorded assets`,
      async () => {
        harness.withExtraEnv({ [variable]: '' });
        expect((await harness.run(`integrate ${agent} --non-interactive`)).exitCode).toBe(0);
        const defaultDir = agent === 'claude' ? '.claude' : '.pi/agent';
        const defaultMcp = agent === 'claude' ? '.claude.json' : `${defaultDir}/mcp.json`;
        const state = harness.stateJsonFile.asJson() as CliState;
        state.config.cliVersion = '1.14.0';
        for (const integration of state.integrations.installed) {
          for (const feature of integration.features) {
            delete feature.attrs?.claudeConfigDir;
            delete feature.attrs?.claudeMcpFile;
            delete feature.attrs?.piConfigDir;
          }
        }
        harness.state().withRawState(JSON.stringify(state));
        rmSync(join(harness.userHome.path, defaultDir, asset));
        harness.withExtraEnv({ [variable]: join(harness.userHome.path, configDir) });
        expect((await harness.run(POST_UPDATE_TRIGGER_COMMAND)).exitCode).toBe(0);
        expect(harness.userHome.exists(`${defaultDir}/${asset}`)).toBe(true);
        expect(harness.userHome.exists(defaultMcp)).toBe(true);
        expect(harness.userHome.exists(`${configDir}/${asset}`)).toBe(false);
        expect(harness.userHome.exists(`${configDir}/${mcp}`)).toBe(false);
        harness.state().withRawState(harness.stateJsonFile.asText());
        expect((await harness.run('system reset --force')).exitCode).toBe(0);
        expect(harness.userHome.exists(`${defaultDir}/${asset}`)).toBe(false);
        expect(harness.userHome.exists(defaultMcp)).toBe(false);
      },
      { timeout: 60000 },
    );

    async function install(): Promise<void> {
      harness.withExtraEnv({ [variable]: join(harness.userHome.path, configDir) });
      const result = await harness.run(`integrate ${agent} --non-interactive`);
      expect(result.exitCode).toBe(0);
      expect(harness.userHome.exists(`${configDir}/${asset}`)).toBe(true);
      expect(harness.userHome.exists(`${configDir}/${mcp}`)).toBe(true);
      expect(
        harness.userHome.exists(
          agent === 'claude' ? '.claude/settings.json' : '.pi/agent/mcp.json',
        ),
      ).toBe(false);
      if (agent === 'claude') {
        const settings = harness.userHome.file(configDir, asset).asText();
        const quotedPrefix = process.platform === 'win32' ? '"' : "'";
        expect(normalizePath(settings)).toContain(
          `${quotedPrefix}${normalizePath(join(harness.userHome.path, configDir))}/hooks/`,
        );
        expect(settings).not.toContain('.claude/hooks');
      }
      harness.state().withRawState(harness.stateJsonFile.asText());
      const status = await harness.run('system status --format json');
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain(configDir);
    }

    it(
      `installs ${agent}, updates its recorded path with a changed override, then resets it`,
      async () => {
        await install();
        const state = harness.stateJsonFile.asJson() as CliState;
        state.config.cliVersion = '1.14.0';
        harness.state().withRawState(JSON.stringify(state));
        rmSync(join(harness.userHome.path, configDir, asset));
        harness.withExtraEnv({ [variable]: join(harness.userHome.path, 'other config') });
        const update = await harness.run(POST_UPDATE_TRIGGER_COMMAND);
        expect(update.exitCode).toBe(0);
        expect(harness.userHome.exists(`${configDir}/${asset}`)).toBe(true);
        expect(harness.userHome.exists(`other config/${asset}`)).toBe(false);
        const recorded = harness.stateJsonFile.asJson() as CliState;
        for (const integration of recorded.integrations.installed) {
          for (const feature of integration.features) feature.attrs = {};
        }
        harness.state().withRawState(JSON.stringify(recorded));
        const reset = await harness.run('system reset --force');
        expect(reset.exitCode).toBe(0);
        expect(harness.userHome.exists(`${configDir}/${asset}`)).toBe(false);
        expect(harness.userHome.exists(`${configDir}/${mcp}`)).toBe(false);
      },
      { timeout: 60000 },
    );

    it(
      `uninstalls ${agent} at its recorded path with an empty override and preserves user content`,
      async () => {
        await install();
        harness.userHome.writeFile(`${configDir}/user.txt`, 'keep');
        harness.withExtraEnv({ [variable]: '' });
        const session = harness.runInteractive(`integrate ${agent}`);
        await chooseCustomize(session);
        await session.decline('secrets detection (currently installed)  Keep?');
        await session.accept('Proceed with removal?');
        await session.decline('MCP server (currently installed)  Keep?');
        await session.accept('Proceed with removal?');
        await skipPluginChange(session);
        const result = await session.waitFinish();
        expect(result.exitCode).toBe(0);
        expect(harness.userHome.exists(`${configDir}/${asset}`)).toBe(false);
        expect(harness.userHome.exists(`${configDir}/${mcp}`)).toBe(false);
        expect(harness.userHome.file(configDir, 'user.txt').asText()).toBe('keep');
      },
      { timeout: 60000 },
    );
  }
});
