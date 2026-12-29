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

// Integration tests for post-update migration (runPostUpdateActions)

import { randomUUID } from 'node:crypto';
import { delimiter, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { SECRETS_INACTIVE_UNAUTHENTICATED } from '@/commands/hook/hook-dependencies.ts';
import { COMPLETION_ANALYSIS_HOOK_FEATURE_ID } from '@/commands/integrate/_common/features/completion-analysis-hook-feature.ts';
import { CONTEXT_AUGMENTATION_FEATURE_ID } from '@/commands/integrate/_common/features/context-augmentation-feature.ts';
import { MCP_CONFIG_RESOURCE_ID } from '@/commands/integrate/_common/features/mcp-server-feature.ts';
import {
  SQAA_HOOK_FEATURE_ID,
  SQAA_INSTRUCTIONS_SUBFEATURE_ID,
} from '@/commands/integrate/_common/features/sqaa-instructions-feature.ts';
import {
  CLAUDE_VORTEX_FEATURE_ID,
  VORTEX_FEATURE_ID,
} from '@/commands/integrate/_common/vortex.ts';
import { CONTEXT_AUGMENTATION_HOOK_FEATURE_ID } from '@/commands/integrate/claude/declaration.ts';
import { detectPlatform } from '@/core/host/environment/platform-detector.ts';
import { buildLocalCagBinaryName } from '@/core/host/install/context-augmentation.ts';
import { CONTEXT_AUGMENTATION_BINARY_NAME } from '@/core/host/install/install-types.ts';
import type {
  CliState,
  InstalledIntegrationFeature,
  IntegrationScope,
} from '@/core/state/state.ts';
import { getDefaultState } from '@/core/state/state.ts';

import { version as CURRENT_VERSION } from '../../../../package.json';
import { POST_UPDATE_TRIGGER_COMMAND } from '../../../_common/isolated-cli-env.js';
import { readCommandEvents } from '../../../_common/telemetry-helpers.ts';
import { hookScriptName, IS_WINDOWS, TestHarness } from '../../harness';
import { expectVortexHookInstalled, readCagInvocations } from '../../harness/cag-helpers';
import type { Dir } from '../../harness/dir';
import { installRecordingStub } from '../../harness/recording-stub.ts';

const CAG_HOOK_ALLOWED_ORG_KEY = 'denis-troller-sonar';

describe('post-update migration', () => {
  let harness: TestHarness;

  function seedPreUnificationFeatures(
    integrationId: string,
    featureIds: string[],
    orgKey = 'o',
  ): void {
    const now = new Date().toISOString();
    const legacyFeature = (featureId: string) => ({
      featureId,
      scope: 'project',
      targetRoot: harness.cwd.path,
      installedByCliVersion: '0.5.0',
      installedAt: now,
      updatedByCliVersion: '0.5.0',
      updatedAt: now,
      dependencies: [],
      resources: [],
      operations: [],
      attrs: {
        orgKey,
        projectKey: 'p',
        serverUrl: 'https://sonarcloud.io',
        scaEnabled: false,
      },
    });

    harness.state().withRawState(
      JSON.stringify({
        version: '1.0',
        lastUpdated: now,
        auth: { isAuthenticated: false, connections: [] },
        agents: {},
        config: { cliVersion: '0.5.0' },
        telemetry: { enabled: false, firstUseDate: now, events: [] },
        agentExtensions: [],
        integrations: {
          installed: [
            {
              id: randomUUID(),
              integrationId,
              installedByCliVersion: '0.5.0',
              installedAt: now,
              updatedByCliVersion: '0.5.0',
              updatedAt: now,
              features: featureIds.map(legacyFeature),
            },
          ],
        },
      }),
    );
  }

  function expectFullClaudeVortexMigration(
    options: { scope?: IntegrationScope; root?: Dir } = {},
  ): InstalledIntegrationFeature | undefined {
    const { scope = 'project', root = harness.cwd } = options;
    const state = harness.stateJsonFile.asJson() as CliState;
    const claude = state.integrations.installed.find(
      (integration) => integration.integrationId === 'claude-code',
    );
    // Claude's SQAA/CAG PostToolUse dispatch merges into the same container
    // as the rest of Vortex, so there is a single `vortex-claude` feature.
    expect(claude?.features.map((feature) => feature.featureId)).toEqual([
      CLAUDE_VORTEX_FEATURE_ID,
    ]);
    const vortex = claude?.features.find(
      (feature) => feature.featureId === CLAUDE_VORTEX_FEATURE_ID,
    );
    expect(vortex?.subfeatures?.map((subfeature) => subfeature.featureId)).toEqual([
      COMPLETION_ANALYSIS_HOOK_FEATURE_ID,
      CONTEXT_AUGMENTATION_FEATURE_ID,
      CONTEXT_AUGMENTATION_HOOK_FEATURE_ID,
      'sqaa-posttooluse',
      'cag-posttooluse',
    ]);
    // Both subfeatures active means the dispatch entry's matcher is the full union.
    expect(root.file('.claude', 'settings.json').asJson().hooks?.PostToolUse).toEqual([
      expect.objectContaining({ matcher: 'Edit|Write|Bash|PowerShell|Monitor|Read' }),
    ]);
    const claudeMdPath = scope === 'global' ? ['.claude', 'CLAUDE.md'] : ['CLAUDE.md'];
    expect(root.file(...claudeMdPath).exists()).toBe(false);
    expect(root.file('.claude', 'settings.json').asJson().hooks?.Stop).toHaveLength(1);
    expectVortexHookInstalled(root, 'claude', scope);
    return vortex;
  }

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it('runs migrations without starting another update', async () => {
    harness.state().withCliVersion('0.5.0');

    const result = await harness.run('update --post-update');

    expect(result.exitCode).toBe(0);
    expect((harness.stateJsonFile.asJson() as CliState).config.cliVersion).toBe(CURRENT_VERSION);
  });

  it('records no command event for update --post-update', async () => {
    harness.state().withTelemetryEnabled().withCliVersion('0.5.0');

    const result = await harness.run('update --post-update');

    expect(result.exitCode).toBe(0);
    expect(readCommandEvents(harness.sonarUserHome.path)).toHaveLength(0);
  });

  it('hides --post-update from update help', async () => {
    const result = await harness.run('update --help');

    expect(result.stdout).toContain('--force');
    expect(result.stdout).not.toContain('--post-update');
  });

  it.each([false, true])(
    'outputs only the hook JSON when the hook triggers post-update migrations (migration fails: %j)',
    async (migrationFails) => {
      seedPreUnificationFeatures('claude-code', [CONTEXT_AUGMENTATION_FEATURE_ID]);
      harness.state().withContextAugmentationBinaryInstalled();
      if (migrationFails) {
        harness.cwd.writeFile('.claude', 'prevents migration from creating the settings directory');
      }

      harness.cwd.writeFile('source.ts', 'const value = 1;');
      const result = await harness.runWithStdin(
        'hook claude-pre-tool-use',
        JSON.stringify({
          tool_name: 'Read',
          tool_input: { file_path: harness.cwd.file('source.ts').path },
        }),
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: SECRETS_INACTIVE_UNAUTHENTICATED,
        },
      });
      expect(result.stderr).toBe('');
      expect((harness.stateJsonFile.asJson() as CliState).config.cliVersion).toBe(CURRENT_VERSION);
      if (!migrationFails) expectVortexHookInstalled(harness.cwd, 'claude');
    },
    { timeout: 30000 },
  );

  it.each([{ managed: true }, { managed: false }])(
    'removes legacy Antigravity project rules only when Sonar-managed (%j)',
    async ({ managed }) => {
      const server = await harness.newFakeServer().withAuthToken('tok').start();
      harness.withAuth(server.baseUrl(), 'tok');
      const rulePath = '.agents/rules/sonar-prompt-secrets.md';
      harness.cwd.writeFile(
        rulePath,
        managed
          ? '---\ntrigger: always_on\n---\n\n# SonarQube secrets scanning for prompts protocol\nOld rules'
          : '# User workspace rules',
      );
      const builder = harness.state().withSecretsBinaryInstalled().withCliVersion('0.5.0');
      const state = builder.build(join(harness.cliHome.path, 'bin'));
      const now = new Date().toISOString();
      const metadata = {
        installedByCliVersion: '0.5.0',
        installedAt: now,
        updatedByCliVersion: '0.5.0',
        updatedAt: now,
      };
      state.integrations.installed = [
        {
          ...metadata,
          id: 'legacy-antigravity',
          integrationId: 'antigravity',
          features: [
            {
              ...metadata,
              featureId: 'prompt-secrets-project-rules',
              scope: 'project',
              targetRoot: harness.cwd.path,
              dependencies: [],
              operations: [],
              resources: [
                {
                  id: 'prompt-secrets-rule-file',
                  resourceType: 'whole-file',
                  path: harness.cwd.file(rulePath).path,
                  updatedByCliVersion: '0.5.0',
                  updatedAt: now,
                },
              ],
            },
          ],
        },
      ];
      builder.withRawState(JSON.stringify(state));

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      expect(harness.cwd.exists(rulePath)).toBe(!managed);
      if (!managed) {
        expect(harness.cwd.file(rulePath).asText()).toBe('# User workspace rules');
      }
    },
    { timeout: 30000 },
  );

  it(
    're-records resources whose declared id changed, preserving the config file',
    async () => {
      // Older installs recorded `<agent>-mcp-config`; the framework now declares a single
      // `mcp-config` id. Reconciliation must re-record it under the new id without
      // disturbing unrelated entries in the agent's config file.
      const now = new Date().toISOString();
      const mcpJson = harness.cwd.file('.mcp.json');
      const codexToml = harness.cwd.file('.codex', 'config.toml');
      harness.cwd.writeFile(
        '.mcp.json',
        JSON.stringify({
          mcpServers: {
            other: { command: 'other-mcp', args: [] },
            sonarqube: { command: 'sonar', args: ['run', 'mcp'] },
          },
        }),
      );
      harness.cwd.writeFile(
        '.codex/config.toml',
        'model = "gpt-5"\n\n[mcp_servers.sonarqube]\ncommand = "sonar"\nargs = ["run", "mcp"]\n',
      );

      const legacyMcpFeature = (resourceId: string, resourceType: string, path: string) => ({
        featureId: 'mcp-server',
        scope: 'project',
        targetRoot: harness.cwd.path,
        installedByCliVersion: '0.5.0',
        installedAt: now,
        updatedByCliVersion: '0.5.0',
        updatedAt: now,
        dependencies: [],
        operations: [],
        resources: [
          {
            id: resourceId,
            resourceType,
            path,
            updatedByCliVersion: '0.5.0',
            updatedAt: now,
          },
        ],
      });

      harness.state().withRawState(
        JSON.stringify({
          version: '1.0',
          lastUpdated: now,
          auth: { isAuthenticated: false, connections: [] },
          agents: {},
          config: { cliVersion: '0.5.0' },
          telemetry: { enabled: false, firstUseDate: now, events: [] },
          agentExtensions: [],
          integrations: {
            installed: [
              {
                id: randomUUID(),
                integrationId: 'claude-code',
                installedByCliVersion: '0.5.0',
                installedAt: now,
                updatedByCliVersion: '0.5.0',
                updatedAt: now,
                features: [legacyMcpFeature('claude-mcp-config', 'json-patch', mcpJson.path)],
              },
              {
                id: randomUUID(),
                integrationId: 'codex',
                installedByCliVersion: '0.5.0',
                installedAt: now,
                updatedByCliVersion: '0.5.0',
                updatedAt: now,
                features: [legacyMcpFeature('codex-mcp-config', 'toml-patch', codexToml.path)],
              },
            ],
          },
        }),
      );

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      const recordedResources = (integrationId: string) =>
        state.integrations.installed
          .find((integration) => integration.integrationId === integrationId)
          ?.features.find((feature) => feature.featureId === 'mcp-server')?.resources;

      expect(recordedResources('claude-code')).toEqual([
        expect.objectContaining({
          id: MCP_CONFIG_RESOURCE_ID,
          resourceType: 'json-patch',
          path: mcpJson.path,
        }),
      ]);
      expect(recordedResources('codex')).toEqual([
        expect.objectContaining({
          id: MCP_CONFIG_RESOURCE_ID,
          resourceType: 'toml-patch',
          path: codexToml.path,
        }),
      ]);

      // Unrelated settings survive the re-applied patch.
      expect(mcpJson.asJson().mcpServers.other).toEqual({ command: 'other-mcp', args: [] });
      expect(mcpJson.asJson().mcpServers.sonarqube.command).toBe('sonar');
      expect(codexToml.asText()).toContain('model = "gpt-5"');
      expect(codexToml.asText()).toContain('[mcp_servers.sonarqube]');
    },
    { timeout: 30000 },
  );

  it(
    'quits quietly when state cannot be read',
    async () => {
      // A corrupt state file must make post-update a silent no-op rather than
      // crash the CLI or overwrite the file.
      harness.state().withRawState('not-valid-json');

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      expect(harness.stateJsonFile.asText()).toBe('not-valid-json');
    },
    { timeout: 15000 },
  );

  it(
    'stops running CAG tools and refreshes the Vortex session-start hook after a CLI upgrade',
    async () => {
      const staleCagVersion = '0.0.0.1';
      const installedBinaryPath = harness.cliHome.file(
        'bin',
        buildLocalCagBinaryName(detectPlatform()),
      ).path;
      harness.state().withRawState(
        JSON.stringify({
          version: '1.0',
          lastUpdated: new Date().toISOString(),
          auth: { isAuthenticated: false, connections: [] },
          agents: {
            'claude-code': {
              configured: true,
              configuredByCliVersion: '0.5.0',
              hooks: { installed: [] },
              skills: { installed: [] },
            },
          },
          config: { cliVersion: '0.5.0' },
          telemetry: { enabled: false, firstUseDate: new Date().toISOString(), events: [] },
          dependencies: {
            installed: [
              {
                id: CONTEXT_AUGMENTATION_BINARY_NAME,
                version: staleCagVersion,
                path: installedBinaryPath,
                updatedByCliVersion: '0.5.0',
                updatedAt: new Date().toISOString(),
              },
            ],
          },
          integrations: {
            installed: [
              {
                id: randomUUID(),
                integrationId: 'claude-code',
                installedByCliVersion: '0.5.0',
                installedAt: new Date().toISOString(),
                updatedByCliVersion: '0.5.0',
                updatedAt: new Date().toISOString(),
                features: [
                  {
                    featureId: CONTEXT_AUGMENTATION_FEATURE_ID,
                    scope: 'project',
                    targetRoot: harness.cwd.path,
                    installedByCliVersion: '0.5.0',
                    installedAt: new Date().toISOString(),
                    updatedByCliVersion: '0.5.0',
                    updatedAt: new Date().toISOString(),
                    dependencies: [{ id: CONTEXT_AUGMENTATION_BINARY_NAME }],
                    resources: [],
                    operations: [],
                    attrs: {
                      orgKey: 'o',
                      projectKey: 'p',
                      serverUrl: 'https://sonarcloud.io',
                      scaEnabled: false,
                    },
                  },
                ],
              },
            ],
          },
          agentExtensions: [],
        }),
      );
      // Copies the current-version CAG stub into <cliHome>/bin so the stop step can spawn it.
      harness.state().withContextAugmentationBinaryInstalled();

      await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      const invocations = readCagInvocations(harness);
      expect(
        invocations.some(
          (i) => i.argv[0] === 'tool' && i.argv[1] === 'stop' && i.argv[2] === '--all',
        ),
      ).toBe(true);
      expectVortexHookInstalled(harness.cwd, 'claude');
    },
    { timeout: 30000 },
  );

  it(
    'migrates pre-unification Claude SQAA and CAG features into the Vortex container',
    async () => {
      seedPreUnificationFeatures(
        'claude-code',
        [SQAA_HOOK_FEATURE_ID, SQAA_INSTRUCTIONS_SUBFEATURE_ID, CONTEXT_AUGMENTATION_FEATURE_ID],
        CAG_HOOK_ALLOWED_ORG_KEY,
      );
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      const vortex = expectFullClaudeVortexMigration();
      expect(vortex?.scope).toBe('project');
      expect(vortex?.targetRoot).toBe(harness.cwd.path);
      expect(vortex?.attrs).toMatchObject({
        orgKey: CAG_HOOK_ALLOWED_ORG_KEY,
        projectKey: 'p',
        serverUrl: 'https://sonarcloud.io',
        scaEnabled: false,
      });
    },
    { timeout: 30000 },
  );

  it(
    'keeps a recorded SonarQube plugin without running the agent CLI after an update',
    async () => {
      const now = new Date().toISOString();
      const binDir = harness.userHome.dir('bin').path;
      const invocations = join(binDir, 'claude-invocations.jsonl');
      installRecordingStub(join(binDir, IS_WINDOWS ? 'claude.exe' : 'claude'), {
        invocationsFile: invocations,
      });
      harness.withExtraEnv({ PATH: [binDir, process.env.PATH].join(delimiter) });
      const plugin = {
        featureId: 'agent-plugin',
        scope: 'global',
        targetRoot: harness.userHome.path,
        installedByCliVersion: '0.5.0',
        installedAt: now,
        updatedByCliVersion: '0.5.0',
        updatedAt: now,
        dependencies: [],
        resources: [],
        operations: [{ id: 'install-agent-plugin' }],
      };
      harness.state().withRawState(
        JSON.stringify({
          ...getDefaultState('0.5.0'),
          integrations: {
            installed: [
              {
                id: randomUUID(),
                integrationId: 'claude-code',
                installedByCliVersion: '0.5.0',
                installedAt: now,
                updatedByCliVersion: '0.5.0',
                updatedAt: now,
                features: [plugin],
              },
            ],
          },
        }),
      );

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      expect(harness.userHome.exists('bin', 'claude-invocations.jsonl')).toBe(false);
      const state = harness.stateJsonFile.asJson() as CliState;
      expect(state.config.cliVersion).toBe(CURRENT_VERSION);
      const claude = state.integrations.installed.find(
        (integration) => integration.integrationId === 'claude-code',
      );
      expect(claude?.features.map((feature) => feature.featureId)).toEqual(['agent-plugin']);
    },
    { timeout: 30000 },
  );

  it(
    'excludes the CAG PostToolUse and PostToolUseFailure hooks when migrating for a non-allowlisted org',
    async () => {
      seedPreUnificationFeatures('claude-code', [
        SQAA_HOOK_FEATURE_ID,
        SQAA_INSTRUCTIONS_SUBFEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
      ]);
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      const claude = state.integrations.installed.find(
        (integration) => integration.integrationId === 'claude-code',
      );
      const vortex = claude?.features.find(
        (feature) => feature.featureId === CLAUDE_VORTEX_FEATURE_ID,
      );
      expect(vortex?.subfeatures?.map((subfeature) => subfeature.featureId)).toEqual([
        COMPLETION_ANALYSIS_HOOK_FEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
        'sqaa-posttooluse',
      ]);
      // Only SQAA's own matcher — CAG never contributed to the union.
      expect(harness.cwd.file('.claude', 'settings.json').asJson().hooks?.PostToolUse).toEqual([
        expect.objectContaining({ matcher: 'Edit|Write' }),
      ]);
    },
    { timeout: 30000 },
  );

  it(
    'installs every Vortex subfeature when migrating a partial pre-unification install',
    async () => {
      seedPreUnificationFeatures(
        'claude-code',
        [SQAA_INSTRUCTIONS_SUBFEATURE_ID],
        CAG_HOOK_ALLOWED_ORG_KEY,
      );
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      const claude = state.integrations.installed.find(
        (integration) => integration.integrationId === 'claude-code',
      );
      const vortex = claude?.features.find(
        (feature) => feature.featureId === CLAUDE_VORTEX_FEATURE_ID,
      );
      expect(vortex?.subfeatures?.map((subfeature) => subfeature.featureId)).toEqual([
        COMPLETION_ANALYSIS_HOOK_FEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
        CONTEXT_AUGMENTATION_HOOK_FEATURE_ID,
        'sqaa-posttooluse',
        'cag-posttooluse',
      ]);
    },
    { timeout: 30000 },
  );

  it(
    'installs every subfeature when migrating a bare pre-unification SQAA hook container',
    async () => {
      seedPreUnificationFeatures('claude-code', [SQAA_HOOK_FEATURE_ID], CAG_HOOK_ALLOWED_ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      const claude = state.integrations.installed.find(
        (integration) => integration.integrationId === 'claude-code',
      );
      const vortex = claude?.features.find(
        (feature) => feature.featureId === CLAUDE_VORTEX_FEATURE_ID,
      );
      expect(vortex?.subfeatures?.map((subfeature) => subfeature.featureId)).toEqual([
        COMPLETION_ANALYSIS_HOOK_FEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
        CONTEXT_AUGMENTATION_HOOK_FEATURE_ID,
        'sqaa-posttooluse',
        'cag-posttooluse',
      ]);
    },
    { timeout: 30000 },
  );

  /**
   * Seeds two fully-installed legacy containers, each with its own recorded
   * subfeatures — contrast with the flat pre-container records
   * `seedPreUnificationFeatures` seeds above.
   */
  function seedContainerizedLegacyVortexFeatures(options: {
    scope?: IntegrationScope;
    targetRoot?: string;
    orgKey?: string;
    vortexSubfeatureIds?: string[];
    sqaaHookSubfeatureIds?: string[];
  }): void {
    const scope = options.scope ?? 'project';
    const targetRoot =
      options.targetRoot ?? (scope === 'global' ? harness.userHome.path : harness.cwd.path);
    const orgKey = options.orgKey ?? CAG_HOOK_ALLOWED_ORG_KEY;
    const vortexSubfeatureIds = options.vortexSubfeatureIds ?? [
      SQAA_INSTRUCTIONS_SUBFEATURE_ID,
      CONTEXT_AUGMENTATION_FEATURE_ID,
      CONTEXT_AUGMENTATION_HOOK_FEATURE_ID,
    ];
    const sqaaHookSubfeatureIds = options.sqaaHookSubfeatureIds ?? [
      'sqaa-posttooluse',
      'cag-posttooluse',
    ];
    const now = new Date().toISOString();
    const legacyContainer = (featureId: string, subfeatureIds: string[]) => ({
      featureId,
      scope,
      targetRoot,
      installedByCliVersion: '0.5.0',
      installedAt: now,
      updatedByCliVersion: '0.5.0',
      updatedAt: now,
      dependencies: [],
      resources: [],
      operations: [],
      attrs: {
        orgKey,
        projectKey: 'p',
        serverUrl: 'https://sonarcloud.io',
        scaEnabled: false,
      },
      subfeatures: subfeatureIds.map((subfeatureId) => ({
        featureId: subfeatureId,
        dependencies: [],
        resources: [],
        operations: [],
      })),
    });

    harness.state().withRawState(
      JSON.stringify({
        version: '1.0',
        lastUpdated: now,
        auth: { isAuthenticated: false, connections: [] },
        agents: {},
        config: { cliVersion: '0.5.0' },
        telemetry: { enabled: false, firstUseDate: now, events: [] },
        agentExtensions: [],
        integrations: {
          installed: [
            {
              id: randomUUID(),
              integrationId: 'claude-code',
              installedByCliVersion: '0.5.0',
              installedAt: now,
              updatedByCliVersion: '0.5.0',
              updatedAt: now,
              features: [
                legacyContainer(VORTEX_FEATURE_ID, vortexSubfeatureIds),
                legacyContainer(SQAA_HOOK_FEATURE_ID, sqaaHookSubfeatureIds),
              ],
            },
          ],
        },
      }),
    );
  }

  it(
    'merges two already-containerized legacy Vortex records into the single vortex-claude container',
    async () => {
      seedContainerizedLegacyVortexFeatures({});
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      expectFullClaudeVortexMigration();
    },
    { timeout: 30000 },
  );

  describe('completion analysis hook migrations', () => {
    it('replaces managed completion instructions in an existing Claude Vortex container', async () => {
      seedContainerizedLegacyVortexFeatures({ scope: 'global' });
      harness.state().withContextAugmentationBinaryInstalled();
      harness.env();
      const state = harness.stateJsonFile.asJson() as CliState;
      const features = state.integrations.installed[0].features;
      features[0].featureId = CLAUDE_VORTEX_FEATURE_ID;
      features[0].subfeatures!.push(...features[1].subfeatures!);
      features.splice(1);
      harness.state().withRawState(JSON.stringify(state));
      harness.userHome.writeFile(
        '.claude/CLAUDE.md',
        'User instructions\n\n<!-- sonar:begin:sonarqube-agentic-analysis-protocol -->\nOld DEEP instructions\n<!-- sonar:end:sonarqube-agentic-analysis-protocol -->\n',
      );
      harness.userHome.writeFile(
        '.claude/settings.json',
        JSON.stringify({
          hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-stop' }] }] },
        }),
      );

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      expect(harness.userHome.file('.claude', 'CLAUDE.md').asText().trim()).toBe(
        'User instructions',
      );
      const settings = harness.userHome.file('.claude', 'settings.json').asJson();
      expect(settings.hooks.Stop).toHaveLength(2);
      expect(settings.hooks.Stop[0].hooks[0].command).toBe('user-stop');
      expect(settings.hooks.Stop[1].hooks[0].command).toContain('sonar-stop');
      expect(settings.hooks.SubagentStop).toBeUndefined();
      expect(settings.hooks.PostToolUse).toBeDefined();
      const updated = harness.stateJsonFile.asJson() as CliState;
      expect(
        updated.integrations.installed[0].features[0].subfeatures?.map((s) => s.featureId),
      ).not.toContain(SQAA_INSTRUCTIONS_SUBFEATURE_ID);
    });
  });

  it(
    'merges two already-containerized legacy Vortex records at global scope',
    async () => {
      seedContainerizedLegacyVortexFeatures({ scope: 'global' });
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      expectFullClaudeVortexMigration({ scope: 'global', root: harness.userHome });
    },
    { timeout: 30000 },
  );

  it(
    'excludes the CAG PostToolUse and PostToolUseFailure hooks when merging two already-containerized records for a non-allowlisted org',
    async () => {
      seedContainerizedLegacyVortexFeatures({ orgKey: 'o' });
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      const claude = state.integrations.installed.find(
        (integration) => integration.integrationId === 'claude-code',
      );
      const vortex = claude?.features.find(
        (feature) => feature.featureId === CLAUDE_VORTEX_FEATURE_ID,
      );
      expect(vortex?.subfeatures?.map((subfeature) => subfeature.featureId)).toEqual([
        COMPLETION_ANALYSIS_HOOK_FEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
        'sqaa-posttooluse',
      ]);
      expect(harness.cwd.file('.claude', 'settings.json').asJson().hooks?.PostToolUse).toEqual([
        expect.objectContaining({ matcher: 'Edit|Write' }),
      ]);
    },
    { timeout: 30000 },
  );

  it(
    "recomputes from current eligibility rather than preserving a predecessor's own excluded subfeature",
    async () => {
      // `sonar-sqaa-hook` only had `sqaa-posttooluse` recorded (as if the CAG hook
      // had been excluded for this org in the past) for an org that IS currently
      // allowlisted. migrateReplacedFeatures/createFeatureApplication always pass
      // subfeatureIds: undefined for a replacement migration and never read a
      // predecessor's own `.subfeatures`, so the merge re-derives from
      // defaultInstallSubfeatureIds + current migrationEligible instead of
      // carrying over that exclusion — cag-posttooluse ends up active again.
      seedContainerizedLegacyVortexFeatures({ sqaaHookSubfeatureIds: ['sqaa-posttooluse'] });
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      expectFullClaudeVortexMigration();
    },
    { timeout: 30000 },
  );

  it(
    'migrates pre-unification Copilot SQAA and Context Augmentation records into one Vortex container',
    async () => {
      seedPreUnificationFeatures('copilot-cli', [
        SQAA_INSTRUCTIONS_SUBFEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
      ]);
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      const copilot = state.integrations.installed.find(
        (integration) => integration.integrationId === 'copilot-cli',
      );
      expect(copilot?.features.map((feature) => feature.featureId)).toEqual([VORTEX_FEATURE_ID]);
      expect(copilot?.features[0].subfeatures?.map((subfeature) => subfeature.featureId)).toEqual([
        COMPLETION_ANALYSIS_HOOK_FEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
      ]);
      const hooks = harness.cwd.file('.github', 'hooks', 'hooks.json').asJson().hooks;
      expect(hooks.agentStop).toEqual([
        expect.objectContaining({
          [IS_WINDOWS ? 'powershell' : 'bash']: expect.stringContaining('sonar-stop'),
        }),
      ]);
      expectVortexHookInstalled(harness.cwd, 'copilot');
    },
    { timeout: 30000 },
  );

  it(
    'migrates pre-unification Cursor SQAA and Context Augmentation records into one Vortex container',
    async () => {
      seedPreUnificationFeatures('cursor', [
        SQAA_INSTRUCTIONS_SUBFEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
      ]);
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      const cursor = state.integrations.installed.find(
        (integration) => integration.integrationId === 'cursor',
      );
      expect(cursor?.features.map((feature) => feature.featureId)).toEqual([VORTEX_FEATURE_ID]);
      expect(cursor?.features[0].subfeatures?.map((subfeature) => subfeature.featureId)).toEqual([
        COMPLETION_ANALYSIS_HOOK_FEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
      ]);
      expect(harness.cwd.file('.cursor', 'rules', 'sonar-agentic-analysis.mdc').exists()).toBe(
        false,
      );
      const hooks = harness.cwd.file('.cursor', 'hooks.json').asJson().hooks;
      expect(hooks.stop).toEqual([
        expect.objectContaining({ command: expect.stringContaining('sonar-stop') }),
      ]);
      expectVortexHookInstalled(harness.cwd, 'cursor');
    },
    { timeout: 30000 },
  );

  it(
    'migrates pre-unification Antigravity SQAA and Context Augmentation records into one Vortex container',
    async () => {
      seedPreUnificationFeatures('antigravity', [
        SQAA_INSTRUCTIONS_SUBFEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
      ]);
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      const antigravity = state.integrations.installed.find(
        (integration) => integration.integrationId === 'antigravity',
      );
      expect(antigravity?.features.map((feature) => feature.featureId)).toEqual([
        VORTEX_FEATURE_ID,
      ]);
      // Antigravity has no session start event, so its container carries no Vortex Context.
      expect(
        antigravity?.features[0].subfeatures?.map((subfeature) => subfeature.featureId),
      ).toEqual([SQAA_INSTRUCTIONS_SUBFEATURE_ID]);
      expect(harness.cwd.file('.agents', 'rules', 'sonar-agentic-analysis.md').asText()).toContain(
        '# Vortex analysis protocol',
      );
      expect(
        harness.cwd.file('.agents', 'skills', 'sonar-context-augmentation', 'SKILL.md').exists(),
      ).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'migrates pre-unification Codex SQAA and Context Augmentation records into one Vortex container',
    async () => {
      seedPreUnificationFeatures('codex', [SQAA_HOOK_FEATURE_ID, CONTEXT_AUGMENTATION_FEATURE_ID]);
      harness.state().withContextAugmentationBinaryInstalled();

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      const codex = state.integrations.installed.find(
        (integration) => integration.integrationId === 'codex',
      );
      expect(codex?.features.map((feature) => feature.featureId)).toEqual([VORTEX_FEATURE_ID]);
      expect(codex?.features[0].subfeatures?.map((subfeature) => subfeature.featureId)).toEqual([
        SQAA_HOOK_FEATURE_ID,
        COMPLETION_ANALYSIS_HOOK_FEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
      ]);
      expect(harness.cwd.file('.codex', 'hooks.json').asJson().hooks?.PostToolUse).toBeDefined();
      expect(harness.cwd.file('.codex', 'hooks.json').asJson().hooks?.Stop).toBeDefined();
      expect(harness.cwd.file('AGENTS.md').exists()).toBe(false);
      expectVortexHookInstalled(harness.cwd, 'codex');
    },
    { timeout: 30000 },
  );

  it(
    'restores deprecated feature records when their Vortex successor fails to apply',
    async () => {
      const deprecatedFeatureIds = [
        SQAA_HOOK_FEATURE_ID,
        SQAA_INSTRUCTIONS_SUBFEATURE_ID,
        CONTEXT_AUGMENTATION_FEATURE_ID,
      ];
      seedPreUnificationFeatures('claude-code', deprecatedFeatureIds);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile('.claude/settings.json', '{ not json');

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      const state = harness.stateJsonFile.asJson() as CliState;
      const claudeFeatures =
        state.integrations.installed.find(
          (integration) => integration.integrationId === 'claude-code',
        )?.features ?? [];
      expect(claudeFeatures.map((feature) => feature.featureId).sort()).toEqual(
        [...deprecatedFeatureIds].sort(),
      );
      expect(claudeFeatures.some((feature) => feature.featureId === CLAUDE_VORTEX_FEATURE_ID)).toBe(
        false,
      );
    },
    { timeout: 30000 },
  );

  it(
    'refreshes declarative Claude hook resources on CLI upgrade',
    async () => {
      const now = new Date().toISOString();
      const pretoolScriptRel = `.claude/hooks/sonar-secrets/build-scripts/${hookScriptName('pretool-secrets')}`;
      const promptScriptRel = `.claude/hooks/sonar-secrets/build-scripts/${hookScriptName('prompt-secrets')}`;
      const settingsRel = '.claude/settings.json';
      const expectedPretoolCommand = IS_WINDOWS
        ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${pretoolScriptRel}"`
        : `'${pretoolScriptRel}'`;
      const expectedPromptCommand = IS_WINDOWS
        ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${promptScriptRel}"`
        : `'${promptScriptRel}'`;

      harness.cwd.writeFile(
        pretoolScriptRel,
        IS_WINDOWS
          ? '$output = sonar analyze --file $file_path 2>$null\n'
          : '#!/bin/bash\noutput=$(sonar analyze --file "$file_path" 2>/dev/null)\n',
      );
      harness.cwd.writeFile(
        promptScriptRel,
        IS_WINDOWS
          ? '$output = sonar analyze --file $file_path 2>$null\n'
          : '#!/bin/bash\noutput=$(sonar analyze --file "$file_path" 2>/dev/null)\n',
      );
      harness.cwd.writeFile(
        settingsRel,
        JSON.stringify(
          {
            hooks: {
              PreToolUse: [
                {
                  matcher: 'Read',
                  hooks: [
                    {
                      type: 'command',
                      command: '.claude/hooks/sonar-secrets/build-scripts/old-pretool.sh',
                      timeout: 60,
                    },
                  ],
                },
              ],
              UserPromptSubmit: [
                {
                  matcher: '*',
                  hooks: [
                    {
                      type: 'command',
                      command: '.claude/hooks/sonar-secrets/build-scripts/old-prompt.sh',
                      timeout: 60,
                    },
                  ],
                },
              ],
            },
          },
          null,
          2,
        ),
      );

      harness.state().withRawState(
        JSON.stringify({
          version: '1.0',
          lastUpdated: now,
          auth: { isAuthenticated: false, connections: [] },
          agents: {
            'claude-code': {
              configured: true,
              configuredByCliVersion: '0.5.0',
              hooks: { installed: [] },
              skills: { installed: [] },
            },
          },
          config: { cliVersion: '0.5.0' },
          telemetry: { enabled: false, firstUseDate: now, events: [] },
          agentExtensions: [],
          integrations: {
            installed: [
              {
                id: randomUUID(),
                integrationId: 'claude-code',
                installedByCliVersion: '0.5.0',
                installedAt: now,
                updatedByCliVersion: '0.5.0',
                updatedAt: now,
                features: [
                  {
                    featureId: 'sonar-secrets-hooks',
                    scope: 'project',
                    targetRoot: harness.cwd.path,
                    installedByCliVersion: '0.5.0',
                    installedAt: now,
                    updatedByCliVersion: '0.5.0',
                    updatedAt: now,
                    resources: [],
                    operations: [],
                  },
                ],
              },
            ],
          },
        }),
      );

      const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

      expect(result.exitCode).toBe(0);
      expect(harness.cwd.file(pretoolScriptRel).asText()).toContain(
        'sonar hook claude-pre-tool-use',
      );
      expect(harness.cwd.file(promptScriptRel).asText()).toContain(
        'sonar hook claude-prompt-submit',
      );

      const settings = harness.cwd.file(settingsRel).asJson();
      expect(settings.hooks?.PreToolUse?.[0]).toEqual({
        matcher: 'Read',
        hooks: [{ type: 'command', command: expectedPretoolCommand, timeout: 60 }],
      });
      expect(settings.hooks?.UserPromptSubmit?.[0]).toEqual({
        matcher: '*',
        hooks: [{ type: 'command', command: expectedPromptCommand, timeout: 60 }],
      });
    },
    { timeout: 15000 },
  );

  describe('legacy telemetry and stats settings', () => {
    function seedLegacyState(telemetryEnabled: boolean, statsEnabled: boolean): void {
      const legacyState = getDefaultState('0.5.0');
      legacyState.telemetry.enabled = telemetryEnabled;
      legacyState.stats = { enabled: statsEnabled };
      // Telemetry enabled so the harness leaves telemetry.enabled unset in the config.
      harness.state().withTelemetryEnabled().withRawState(JSON.stringify(legacyState));
    }

    it(
      'carries opt-outs from state into the config store',
      async () => {
        seedLegacyState(false, false);

        const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

        expect(result.exitCode).toBe(0);
        const config = harness.cliHome.file('cli-config.properties').asText();
        expect(config).toContain('telemetry.enabled=false');
        expect(config).toContain('stats.enabled=false');
        const state = harness.stateJsonFile.asJson() as CliState;
        expect(state.telemetry.enabled).toBeUndefined();
        expect(state.stats).toBeUndefined();
      },
      { timeout: 15000 },
    );

    it(
      'leaves the config store unset when state has telemetry and stats enabled',
      async () => {
        seedLegacyState(true, true);

        const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

        expect(result.exitCode).toBe(0);
        expect(harness.cliHome.exists('cli-config.properties')).toBe(false);
        const state = harness.stateJsonFile.asJson() as CliState;
        expect(state.telemetry.enabled).toBeUndefined();
        expect(state.stats).toBeUndefined();
      },
      { timeout: 15000 },
    );

    it(
      'keeps a value already in the config store',
      async () => {
        seedLegacyState(false, false);
        harness.cliHome.writeFile('cli-config.properties', 'telemetry.enabled=true\n');

        const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND);

        expect(result.exitCode).toBe(0);
        const config = harness.cliHome.file('cli-config.properties').asText();
        expect(config).toContain('telemetry.enabled=true');
        expect(config).not.toContain('telemetry.enabled=false');
      },
      { timeout: 15000 },
    );
  });

  describe('trigger', () => {
    const STALE_CLI_VERSION = '0.5.0';

    function seedStaleCliVersion(): void {
      const now = new Date().toISOString();
      harness.state().withRawState(
        JSON.stringify({
          version: '1.0',
          lastUpdated: now,
          auth: { isAuthenticated: false, connections: [] },
          agents: {
            'claude-code': {
              configured: false,
              configuredByCliVersion: STALE_CLI_VERSION,
              hooks: { installed: [] },
              skills: { installed: [] },
            },
          },
          config: { cliVersion: STALE_CLI_VERSION },
          telemetry: { enabled: false, firstUseDate: now, events: [] },
          agentExtensions: [],
          integrations: { installed: [] },
        }),
      );
    }

    function persistedCliVersion(): string {
      return (harness.stateJsonFile.asJson() as CliState).config.cliVersion;
    }

    // --version and --help exit before the root preAction hook migrations run from.
    for (const flag of ['--version', '--help']) {
      it(
        `leaves the persisted CLI version stale for ${flag}`,
        async () => {
          seedStaleCliVersion();

          const result = await harness.run(flag);

          expect(result.exitCode).toBe(0);
          expect(persistedCliVersion()).toBe(STALE_CLI_VERSION);
        },
        { timeout: 15000 },
      );
    }

    // An unknown command exits 1 but still reaches the root action, so it migrates.
    const migratingInvocations = [
      { label: 'a bare invocation', command: '', exitCode: 0 },
      { label: 'an unknown command', command: 'not-a-real-command', exitCode: 1 },
      { label: 'a nested subcommand', command: 'system status', exitCode: 0 },
    ];
    for (const { label, command, exitCode } of migratingInvocations) {
      it(
        `migrates on ${label}`,
        async () => {
          seedStaleCliVersion();

          const result = await harness.run(command);

          expect(result.exitCode).toBe(exitCode);
          expect(persistedCliVersion()).toBe(CURRENT_VERSION);
        },
        { timeout: 15000 },
      );
    }
  });
});
