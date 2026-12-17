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

// Integration tests for the Context Augmentation step inside `sonar integrate
// claude`, `sonar integrate copilot`, and `sonar integrate codex`.

import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { CONTEXT_AUGMENTATION_FEATURE_ID } from '@/commands/integrate/_common/features/context-augmentation-feature.js';
import {
  CONTEXT_AUGMENTATION_SKILL_RESOURCE_ID,
  isVortexFeature,
  VORTEX_FEATURE_ID,
  VORTEX_PROMOTION_MESSAGE,
} from '@/commands/integrate/_common/vortex.js';
import { antigravityIntegration } from '@/commands/integrate/antigravity/declaration.js';
import { CLAUDE_INTEGRATION_ID } from '@/commands/integrate/claude/declaration.js';
import { CODEX_INTEGRATION_ID, codexIntegration } from '@/commands/integrate/codex/declaration.js';
import { COPILOT_INTEGRATION_ID } from '@/commands/integrate/copilot/declaration.js';
import {
  CURSOR_INTEGRATION_ID,
  cursorIntegration,
} from '@/commands/integrate/cursor/declaration.js';
import { detectPlatform } from '@/core/host/environment/platform-detector.ts';
import { buildLocalCagBinaryName } from '@/core/host/install/context-augmentation.js';
import { SONAR_CONTEXT_AUGMENTATION_VERSION } from '@/core/host/install/signatures.ts';
import type { CliState, InstalledIntegrationFeature } from '@/core/state/state.ts';

import { TestHarness } from '../../harness';
import {
  expectVortexHookAbsent,
  expectVortexHookInstalled,
  readCagInvocations as readInvocations,
} from '../../harness/cag-helpers';

function loadState(harness: TestHarness): CliState {
  return harness.stateJsonFile.asJson() as CliState;
}

interface RecordedCagFeature {
  integrationId: string;
  feature: InstalledIntegrationFeature;
}

function providesContextAugmentation(feature: InstalledIntegrationFeature): boolean {
  return (
    feature.featureId === CONTEXT_AUGMENTATION_FEATURE_ID ||
    (isVortexFeature(feature) &&
      (feature.subfeatures ?? []).some(
        (subfeature) => subfeature.featureId === CONTEXT_AUGMENTATION_FEATURE_ID,
      ))
  );
}

function findRecordedCagFeature(
  state: CliState,
  integrationId?: string,
): RecordedCagFeature | undefined {
  for (const integration of state.integrations.installed) {
    if (integrationId && integration.integrationId !== integrationId) {
      continue;
    }
    for (const feature of integration.features) {
      if (!providesContextAugmentation(feature)) {
        continue;
      }
      return {
        integrationId: integration.integrationId,
        feature,
      };
    }
  }
  return undefined;
}

function expectRecordedCagFeature(
  state: CliState,
  args: {
    integrationId: string;
    targetRoot: string;
    scaEnabled: boolean;
    serverUrl: string;
  },
): void {
  const entry = findRecordedCagFeature(state, args.integrationId);
  expect(entry).toBeDefined();
  if (!entry) {
    return;
  }
  expect(entry.integrationId).toBe(args.integrationId);
  expect(entry.feature.scope).toBe('global');
  expect(entry.feature.targetRoot).toBe(args.targetRoot);
  expect(entry.feature.attrs).toMatchObject({
    orgKey: ORG_KEY,
    scaEnabled: args.scaEnabled,
    serverUrl: args.serverUrl,
  });
}

const PROJECT_KEY = 'my-project';
const ORG_KEY = 'my-org';
const ORG_UUID = `${ORG_KEY}-uuid-v4`;
const TOKEN = 'cloud-token';

describe('shared legacy Context Augmentation skill', () => {
  const relativePath = join('.agents', 'skills', 'sonar-context-augmentation', 'SKILL.md');
  const legacyContent = '# Legacy shared skill\n';
  let harness: TestHarness;

  function recordLegacyOwner(state: CliState, ownerId: string) {
    const subfeature = findRecordedCagFeature(state, ownerId)?.feature.subfeatures?.find(
      (record) => record.featureId === CONTEXT_AUGMENTATION_FEATURE_ID,
    );
    if (!subfeature) throw new Error('Expected the owner to have Vortex Context configured.');

    subfeature.resources = [
      ...(subfeature.resources ?? []),
      {
        id: CONTEXT_AUGMENTATION_SKILL_RESOURCE_ID,
        resourceType: 'whole-file',
        path: harness.userHome.file(relativePath).path,
        updatedAt: '2026-01-01T00:00:00.000Z',
        updatedByCliVersion: '1.0.0',
      },
    ];
  }

  async function prepareIntegration() {
    const server = await harness
      .newFakeServer()
      .withAuthToken(TOKEN)
      .withVortexEntitlement(ORG_KEY, ORG_UUID)
      .start();
    const serverUrl = server.baseUrl();
    harness.withAuth(serverUrl, TOKEN, ORG_KEY);
    harness.state().withContextAugmentationBinaryInstalled().withSecretsBinaryInstalled();
    const extraEnv = {
      SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
      SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
    };
    return (name: string) => harness.run(`integrate ${name} --non-interactive`, { extraEnv });
  }

  beforeEach(async () => {
    harness = await TestHarness.create();
    await harness.newFakeBinariesServer().start();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'removes a standalone Codex skill when upgrading while logged out',
    async () => {
      const root = harness.cwd.path;
      const skill = harness.cwd.file(relativePath);
      const state = harness
        .state()
        .withCliVersion('1.4.0.3748')
        .withContextAugmentationBinaryInstalled()
        .withInstalledIntegrationFeature(codexIntegration, VORTEX_FEATURE_ID, 'project', root)
        .build(join(harness.cliHome.path, 'bin'));
      const record = state.integrations.installed[0].features[0];
      record.featureId = CONTEXT_AUGMENTATION_FEATURE_ID;
      record.resources = [
        {
          id: CONTEXT_AUGMENTATION_SKILL_RESOURCE_ID,
          resourceType: 'whole-file',
          path: skill.path,
          updatedAt: '2026-01-01T00:00:00.000Z',
          updatedByCliVersion: '1.4.0.3748',
        },
      ];
      delete record.subfeatures;
      harness.state().withRawState(JSON.stringify(state));
      harness.cwd.writeFile(relativePath, legacyContent);

      const result = await harness.run('system status');

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('you are not logged in');
      const installed = loadState(harness).integrations.installed[0];
      expect(installed.features.map((feature) => feature.featureId)).toEqual([VORTEX_FEATURE_ID]);
      expect(skill.exists()).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'keeps a failed reset target so retry can remove the shared skill',
    async () => {
      const home = harness.userHome.path;
      const skill = harness.userHome.file(relativePath);
      const cursorHooks = join('.cursor', 'hooks.json');
      const state = harness
        .state()
        .withInstalledIntegrationFeature(codexIntegration, VORTEX_FEATURE_ID, 'global', home)
        .withInstalledIntegrationFeature(cursorIntegration, VORTEX_FEATURE_ID, 'global', home)
        .withInstalledIntegrationFeature(
          cursorIntegration,
          VORTEX_FEATURE_ID,
          'project',
          harness.cwd.path,
        )
        .build();
      recordLegacyOwner(state, CODEX_INTEGRATION_ID);
      recordLegacyOwner(state, CURSOR_INTEGRATION_ID);
      harness.state().withRawState(JSON.stringify(state));
      harness.userHome.writeFile(relativePath, legacyContent);
      harness.userHome.writeFile(cursorHooks, '{');

      const reset = await harness.run('system reset --force');

      expect(reset.exitCode).toBe(0);
      expect(reset.stdout).toContain('contains invalid JSON');
      expect(skill.asText()).toBe(legacyContent);
      const saved = loadState(harness);
      expect(saved.integrations.installed).toMatchObject([
        {
          integrationId: CURSOR_INTEGRATION_ID,
          features: [{ featureId: VORTEX_FEATURE_ID, scope: 'global', targetRoot: home }],
        },
      ]);
      harness.state().withRawState(JSON.stringify(saved));
      harness.userHome.writeFile(cursorHooks, '{}');

      const retry = await harness.run('system reset --force');

      expect(retry.exitCode).toBe(0);
      expect(retry.stdout).toContain('CLI has been successfully reset');
      expect(skill.exists()).toBe(false);
    },
    { timeout: 30000 },
  );

  it.each(['codex', 'cursor'] as const)(
    'preserves an unrecorded skill when installing %s',
    async (agent) => {
      const integrate = await prepareIntegration();
      harness.userHome.writeFile(relativePath, legacyContent);

      expect((await integrate(agent)).exitCode).toBe(0);
      expectVortexHookInstalled(harness.userHome, agent, 'global');
      expect(harness.userHome.file(relativePath).asText()).toBe(legacyContent);
    },
    { timeout: 30000 },
  );

  it.each([
    ['codex', 'cursor', CURSOR_INTEGRATION_ID],
    ['cursor', 'codex', CODEX_INTEGRATION_ID],
  ])(
    'preserves the skill when installing %s while %s still owns it',
    async (agent, owner, ownerId) => {
      const integrate = await prepareIntegration();
      expect((await integrate(owner)).exitCode).toBe(0);
      const state = loadState(harness);
      const skill = harness.userHome.file(relativePath);
      harness.userHome.writeFile(relativePath, legacyContent);
      recordLegacyOwner(state, ownerId);
      harness.state().withRawState(JSON.stringify(state));

      expect((await integrate(agent)).exitCode).toBe(0);
      expect(skill.asText()).toBe(legacyContent);
      harness.state().withRawState(JSON.stringify(loadState(harness)));

      expect((await integrate(owner)).exitCode).toBe(0);
      expect(skill.exists()).toBe(false);
      expectVortexHookInstalled(harness.userHome, 'codex', 'global');
      expectVortexHookInstalled(harness.userHome, 'cursor', 'global');
    },
    { timeout: 30000 },
  );

  it('removes the skill when a full reset removes both recorded owners', async () => {
    const home = harness.userHome.path;
    const state = harness
      .state()
      .withInstalledIntegrationFeature(codexIntegration, VORTEX_FEATURE_ID, 'global', home)
      .withInstalledIntegrationFeature(cursorIntegration, VORTEX_FEATURE_ID, 'global', home)
      .build();
    recordLegacyOwner(state, CODEX_INTEGRATION_ID);
    recordLegacyOwner(state, CURSOR_INTEGRATION_ID);
    harness.state().withRawState(JSON.stringify(state));
    harness.userHome.writeFile(relativePath, legacyContent);

    const result = await harness.run('system reset --force');

    expect(result.exitCode).toBe(0);
    expect(harness.userHome.file(relativePath).exists()).toBe(false);
  });

  it('preserves an unrecorded skill when a reset removes a project Antigravity install', async () => {
    const state = harness
      .state()
      .withInstalledIntegrationFeature(
        antigravityIntegration,
        VORTEX_FEATURE_ID,
        'project',
        harness.cwd.path,
      )
      .build();
    harness.state().withRawState(JSON.stringify(state));
    harness.cwd.writeFile(relativePath, legacyContent);

    const result = await harness.run('system reset --force');

    expect(result.exitCode).toBe(0);
    expect(harness.cwd.file(relativePath).asText()).toBe(legacyContent);
  });
});

describe('integrate claude — Context Augmentation', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    await harness.newFakeBinariesServer().start();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it.each([
    { scaEnabled: false, packageCheckEnabled: true, expected: true },
    { scaEnabled: true, packageCheckEnabled: true, expected: true },
    { scaEnabled: false, packageCheckEnabled: false, expected: false },
    { scaEnabled: true, packageCheckEnabled: false, expected: false },
    { scaEnabled: true, packageCheckEnabled: undefined, expected: true },
    { scaEnabled: false, packageCheckEnabled: undefined, expected: false },
  ])(
    'installs the CAG session-start hook globally with enabled=$scaEnabled, packageCheckEnabled=$packageCheckEnabled',
    async ({ scaEnabled, packageCheckEnabled, expected }) => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .withScaEnabled(scaEnabled, { packageCheckEnabled })
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      // A global install never binds the binary to one project via `tool integrate` —
      // the hook resolves the project at runtime instead.
      const invoked = readInvocations(harness).filter((i) => i.argv[1] === 'integrate');
      expect(invoked).toEqual([]);
      expectVortexHookInstalled(harness.userHome, 'claude', 'global');
      expectVortexHookAbsent(harness.cwd, 'claude');

      // State records the declarative feature.
      const state = loadState(harness);
      expectRecordedCagFeature(state, {
        integrationId: CLAUDE_INTEGRATION_ID,
        targetRoot: harness.userHome.path,
        scaEnabled: expected,
        serverUrl,
      });
    },
    { timeout: 30000 },
  );

  it(
    'records scaEnabled=false and warns when the package-check enablement check fails',
    async () => {
      // No .withScaEnabled() call → fake server returns 404 for the SCA endpoint.
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('Could not verify dependency-check availability');
      expectVortexHookInstalled(harness.userHome, 'claude', 'global');
      const state = loadState(harness);
      expectRecordedCagFeature(state, {
        integrationId: CLAUDE_INTEGRATION_ID,
        targetRoot: harness.userHome.path,
        scaEnabled: false,
        serverUrl,
      });
    },
    { timeout: 30000 },
  );

  it(
    'deletes the skill file left by a pre-hook CLI',
    async () => {
      const legacySkillPath = ['.claude', 'skills', 'sonar-context-augmentation', 'SKILL.md'];
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .withScaEnabled(true)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      // The container's legacyCleanups run against the actual install target,
      // which is the global root now that every agent install is global.
      harness.userHome.writeFile(join(...legacySkillPath), '# stale skill\n');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      expect(harness.userHome.exists(...legacySkillPath)).toBe(false);
    },
    { timeout: 30000 },
  );

  it(
    'fails the install and records nothing when the hook config file holds invalid JSON',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .withScaEnabled(true)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.userHome.writeFile('.claude/settings.json', '{ not json');
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('contains invalid JSON');
      expectVortexHookAbsent(harness.userHome, 'claude', 'global');
      expect(findRecordedCagFeature(loadState(harness))).toBeUndefined();
    },
    { timeout: 30000 },
  );

  it(
    'skips CAG entirely when __SQCLI_DEV_SKIP_CAG is set',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .start();
      harness.withAuth(server.baseUrl(), TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${server.baseUrl()}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const serverUrl = server.baseUrl();
      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          __SQCLI_DEV_SKIP_CAG: '1',
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      // No init/skill invocations — only --version probes (if any) are allowed
      const invocations = readInvocations(harness);
      const nonProbe = invocations.filter((i) => i.argv[0] !== '--version');
      expect(nonProbe).toEqual([]);
      expectVortexHookAbsent(harness.cwd, 'claude');
      const state = loadState(harness);
      expect(findRecordedCagFeature(state)).toBeUndefined();
    },
    { timeout: 30000 },
  );

  it(
    'skips CAG with a warning when the org is not allowed to use it',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID, { allowed: false })
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const nonProbe = readInvocations(harness).filter((i) => i.argv[0] !== '--version');
      expect(nonProbe).toEqual([]);
      const state = loadState(harness);
      expect(findRecordedCagFeature(state)).toBeUndefined();
      expectVortexHookAbsent(harness.cwd, 'claude');
      expect(`${result.stdout}\n${result.stderr}`).toContain(VORTEX_PROMOTION_MESSAGE);
    },
    { timeout: 30000 },
  );

  it(
    'installs CAG when the org is entitled but consumption limit is reached',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID, { allowed: false, hasEntitlement: true })
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toContain('Vortex usage limit has been reached');
      const state = loadState(harness);
      expect(findRecordedCagFeature(state)).toBeDefined();
      expectVortexHookInstalled(harness.userHome, 'claude', 'global');
    },
    { timeout: 30000 },
  );

  it(
    'skips CAG with a warning when the entitlement check fails',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withCagEntitlementStatusCode(500)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const nonProbe = readInvocations(harness).filter((i) => i.argv[0] !== '--version');
      expect(nonProbe).toEqual([]);
      const state = loadState(harness);
      expect(findRecordedCagFeature(state)).toBeUndefined();
      expectVortexHookAbsent(harness.cwd, 'claude');
      expect(result.stderr).toContain('Could not check whether Vortex is available.');
    },
    { timeout: 30000 },
  );

  it(
    'downloads, verifies, and extracts CAG when the binary is absent',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      // No withContextAugmentationBinaryInstalled() — let the install pipeline run.
      await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      // The versioned binary must be on disk under <cliHome>/bin.
      const versionedName = buildLocalCagBinaryName(detectPlatform());
      expect(harness.cliHome.file('bin', versionedName).exists()).toBe(true);

      // state.json records the installed dependency even when the subsequent
      // feature setup fails.
      const state = loadState(harness);
      const installed = state.dependencies.installed.find(
        (d) => d.id === 'sonar-context-augmentation',
      );
      expect(installed).toBeDefined();
      expect(installed?.version).toBe(SONAR_CONTEXT_AUGMENTATION_VERSION);
    },
    { timeout: 60000 },
  );

  it(
    'suppresses CAG stdout/stderr on success',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled({
        stdoutLine: 'cag-stdout-diagnostic',
        stderrLine: 'cag-stderr-diagnostic',
      });
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('cag-stdout-diagnostic');
      expect(result.stderr).not.toContain('cag-stderr-diagnostic');
    },
    { timeout: 30000 },
  );

  // `tool integrate` (the eager project-binding step) only ever ran for a
  // project-scope install with a resolved key. Every agent install is global
  // now, so that step — and its failure modes — is unreachable; the hook
  // resolves the project at runtime instead. No replacement test needed.

  it(
    'installs CAG on SonarQube Cloud with no project key',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      // No sonar-project.properties — projectKey is undefined.

      const result = await harness.run('integrate claude --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const invoked = readInvocations(harness).filter((i) => i.argv[1] === 'integrate');
      expect(invoked).toEqual([]);
      const state = loadState(harness);
      expect(findRecordedCagFeature(state)).toBeDefined();
      expectVortexHookInstalled(harness.userHome, 'claude', 'global');
    },
    { timeout: 30000 },
  );

  it(
    'emits info (not warn) and skips CAG on SonarQube Server without an org',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .start();
      // No org — SonarQube Server auth
      harness.withAuth(server.baseUrl(), TOKEN);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [`sonar.host.url=${server.baseUrl()}`, `sonar.projectKey=${PROJECT_KEY}`].join('\n'),
      );

      // No SONARQUBE_CLI_SONARCLOUD_URL override → localhost is treated as SQS
      const result = await harness.run('integrate claude --non-interactive');

      expect(result.exitCode).toBe(0);
      // No CAG subprocesses invoked
      const nonProbe = readInvocations(harness).filter((i) => i.argv[0] !== '--version');
      expect(nonProbe).toEqual([]);
      expectVortexHookAbsent(harness.cwd, 'claude');
      expect(result.stdout + result.stderr).toContain(
        'Vortex requires SonarQube Server 2026.5 Enterprise or later.',
      );
      expect(result.stdout + result.stderr).not.toContain('organization are required');
    },
    { timeout: 30000 },
  );
});

describe('integrate copilot — Context Augmentation', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'installs the CAG session-start hook globally for copilot',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .withScaEnabled(false)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate copilot --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const invoked = readInvocations(harness).filter((i) => i.argv[1] === 'integrate');
      expect(invoked).toEqual([]);
      expect(result.stdout).not.toContain('Running: sonar-context-augmentation');
      expectVortexHookInstalled(harness.userHome, 'copilot', 'global');
      expectVortexHookAbsent(harness.cwd, 'copilot');

      // State records the declarative feature under the Copilot integration.
      const state = loadState(harness);
      expectRecordedCagFeature(state, {
        integrationId: COPILOT_INTEGRATION_ID,
        targetRoot: harness.userHome.path,
        scaEnabled: false,
        serverUrl,
      });
    },
    { timeout: 30000 },
  );
});

describe('integrate codex — Context Augmentation', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'installs the CAG session-start hook globally for codex',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .withScaEnabled(false)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate codex --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const invoked = readInvocations(harness).filter((i) => i.argv[1] === 'integrate');
      expect(invoked).toEqual([]);
      expect(result.stdout).not.toContain('Running: sonar-context-augmentation');
      expectVortexHookInstalled(harness.userHome, 'codex', 'global');
      expectVortexHookAbsent(harness.cwd, 'codex');

      const state = loadState(harness);
      expectRecordedCagFeature(state, {
        integrationId: CODEX_INTEGRATION_ID,
        targetRoot: harness.userHome.path,
        scaEnabled: false,
        serverUrl,
      });
    },
    { timeout: 30000 },
  );

  it(
    'skips CAG entirely when __SQCLI_DEV_SKIP_CAG is set',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate codex --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
          __SQCLI_DEV_SKIP_CAG: '1',
        },
      });

      expect(result.exitCode).toBe(0);
      const nonProbe = readInvocations(harness).filter((i) => i.argv[0] !== '--version');
      expect(nonProbe).toEqual([]);
      const state = loadState(harness);
      expect(findRecordedCagFeature(state)).toBeUndefined();
      expectVortexHookAbsent(harness.cwd, 'codex');
    },
    { timeout: 30000 },
  );

  it(
    'skips CAG with a warning when the org is not allowed to use it',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID, { allowed: false })
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate codex --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const nonProbe = readInvocations(harness).filter((i) => i.argv[0] !== '--version');
      expect(nonProbe).toEqual([]);
      expectVortexHookAbsent(harness.cwd, 'codex');
      expect(`${result.stdout}\n${result.stderr}`).toContain(VORTEX_PROMOTION_MESSAGE);
    },
    { timeout: 30000 },
  );

  it(
    'installs CAG on SonarQube Cloud with no project key',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      // No sonar-project.properties — projectKey is undefined.

      const result = await harness.run('integrate codex --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const invoked = readInvocations(harness).filter((i) => i.argv[1] === 'integrate');
      expect(invoked).toEqual([]);
      expect(findRecordedCagFeature(loadState(harness))).toBeDefined();
      expectVortexHookInstalled(harness.userHome, 'codex', 'global');
    },
    { timeout: 30000 },
  );
});

describe('integrate grok-build — Context Augmentation', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it(
    'installs the CAG session-start hook globally for Grok Build',
    async () => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withProject(PROJECT_KEY)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .withScaEnabled(false)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);
      harness.state().withContextAugmentationBinaryInstalled();
      harness.cwd.writeFile(
        'sonar-project.properties',
        [
          `sonar.host.url=${serverUrl}`,
          `sonar.projectKey=${PROJECT_KEY}`,
          `sonar.organization=${ORG_KEY}`,
        ].join('\n'),
      );

      const result = await harness.run('integrate grok-build --non-interactive', {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const invoked = readInvocations(harness).filter((i) => i.argv[1] === 'integrate');
      expect(invoked).toEqual([]);
      expect(result.stdout).not.toContain('Running: sonar-context-augmentation');
      expectVortexHookInstalled(harness.userHome, 'cursor', 'global');
      expectVortexHookAbsent(harness.cwd, 'cursor');

      const state = loadState(harness);
      expectRecordedCagFeature(state, {
        integrationId: CURSOR_INTEGRATION_ID,
        targetRoot: harness.userHome.path,
        scaEnabled: false,
        serverUrl,
      });
    },
    { timeout: 30000 },
  );
});

describe('integrate <agent> — Context Augmentation (global install, no project)', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  const AGENTS = [
    ['claude', 'integrate claude --non-interactive'],
    ['copilot', 'integrate copilot --non-interactive'],
    ['codex', 'integrate codex --non-interactive'],
    ['cursor', 'integrate grok-build --non-interactive'],
    ['devin', 'integrate devin --non-interactive'],
  ] as const;

  it.each(AGENTS)(
    'installs CAG under the global root on "integrate %s" when the org is entitled',
    async (agent, command) => {
      const server = await harness
        .newFakeServer()
        .withAuthToken(TOKEN)
        .withVortexEntitlement(ORG_KEY, ORG_UUID)
        .start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);

      const result = await harness.run(command, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      // `tool integrate` needs a project key, so a global install ships the hook
      // without binding the binary to one.
      const invoked = readInvocations(harness).filter((i) => i.argv[1] === 'integrate');
      expect(invoked).toEqual([]);
      expect(findRecordedCagFeature(loadState(harness))?.feature.scope).toBe('global');
      expectVortexHookInstalled(harness.userHome, agent, 'global');
      expectVortexHookAbsent(harness.cwd, agent);
    },
    { timeout: 30000 },
  );

  it.each(AGENTS)(
    'skips CAG entirely on "integrate %s" when the org is not entitled',
    async (agent, command) => {
      // No CAG entitlement configured on the server.
      const server = await harness.newFakeServer().withAuthToken(TOKEN).start();
      const serverUrl = server.baseUrl();
      harness.withAuth(serverUrl, TOKEN, ORG_KEY);

      const result = await harness.run(command, {
        extraEnv: {
          SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
          SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
        },
      });

      expect(result.exitCode).toBe(0);
      const nonProbe = readInvocations(harness).filter((i) => i.argv[0] !== '--version');
      expect(nonProbe).toEqual([]);
      const state = loadState(harness);
      expect(findRecordedCagFeature(state)).toBeUndefined();
      expectVortexHookAbsent(harness.userHome, agent, 'global');
    },
    { timeout: 30000 },
  );
});
