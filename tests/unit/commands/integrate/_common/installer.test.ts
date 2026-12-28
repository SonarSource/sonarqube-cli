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

import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import {
  type DependencyDeclaration,
  type FeatureContainer,
  type FeatureDeclaration,
  installIntegration,
  type IntegrationDeclaration,
  IntegrationRegistry,
  wholeFile,
} from '@/core/framework/features';
import logger from '@/core/observability/logger.ts';
import { type CliState, getDefaultState } from '@/core/state/state.ts';
import * as stateRepository from '@/core/state/state-repository.ts';
import { QuietConsole } from '@/core/ui/quiet-console.ts';

import { FakeConsole } from '../../../../_common/fake-console.ts';

let fake: FakeConsole;

beforeEach(() => {
  fake = new FakeConsole();
});

describe('generic integration installer', () => {
  let tempDir: string;
  let registry: IntegrationRegistry;
  let loadStateSpy: ReturnType<typeof spyOn>;
  let updateStateSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sonar-cli-installer-'));
    registry = new IntegrationRegistry();
    loadStateSpy = spyOn(stateRepository, 'loadState').mockReturnValue(getDefaultState('test'));
    updateStateSpy = spyOn(stateRepository, 'updateState').mockImplementation((update) =>
      update(stateRepository.loadState()),
    );
  });

  afterEach(() => {
    loadStateSpy.mockRestore();
    updateStateSpy.mockRestore();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('shows externally owned actions in the summary without recording or offering to remove them', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    const calls: string[] = [];
    const integration = registerIntegration(registry, 'external-action', [
      {
        id: 'plugin',
        displayName: 'External plugin',
        recordInstallation: false,
        operations: [
          {
            id: 'install',
            apply: () => {
              calls.push('install');
            },
          },
        ],
      },
    ]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const installed = await installIntegration({
        registry,
        integrationId: integration.id,
        options: {},
        targetRoot: tempDir,
        scope: 'global',
        console: fake,
        nonInteractive: true,
      });
      expect(installed.map((feature) => feature.featureId)).toEqual(['plugin']);
      expect(state.integrations.installed).toEqual([]);
    }
    expect(calls).toEqual(['install', 'install']);
    expect(fake.calls.some((call) => call.method === 'phase' && call.args[0] === 'Installed')).toBe(
      true,
    );
  });

  it('continues past a reported feature failure without reporting it as installed', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    const integration = registerIntegration(registry, 'optional-failure', [
      {
        id: 'plugin',
        displayName: 'External plugin',
        postFailureExample: { title: 'Setup remaining', lines: ['manual install command'] },
        operations: [
          {
            id: 'install',
            apply: () => {
              return { reason: 'Plugin installation skipped' };
            },
          },
        ],
      },
      {
        id: 'other',
        displayName: 'Other feature',
        operations: [{ id: 'other-operation', apply: () => undefined }],
      },
    ]);
    const installed = await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'global',
      console: fake,
      nonInteractive: true,
    });
    expect(installed.map((feature) => feature.featureId)).toEqual(['other']);
    expect(state.integrations.installed[0]?.features.map((feature) => feature.featureId)).toEqual([
      'other',
    ]);
    expect(hasUiCall('warn', 'Plugin installation skipped')).toBe(false);
    expect(fake.calls.some((call) => call.method === 'outro')).toBe(false);
    expect(hasUiCall('warn', 'Setup completed with 1 issue · 1 of 2 components installed')).toBe(
      true,
    );
    const phase = fake.calls.find(
      (call) => call.method === 'phase' && call.args[0] === 'Not installed',
    );
    expect(phase?.args[1]).toEqual([
      expect.objectContaining({
        text: 'External plugin',
        status: 'failed',
        subItems: ['Plugin installation skipped', 'manual install command'],
      }),
    ]);
  });

  it('applies selected resources and operations, records state, and emits generic messages', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    const operationCalls: string[] = [];
    const integration = registerIntegration(registry, 'installer-success', [
      {
        id: 'feature',
        displayName: 'Feature',
        resources: [
          wholeFile({
            id: 'file',
            displayName: 'Config file',
            targetPath: join(tempDir, 'config.txt'),
            content: 'enabled=true\n',
          }),
        ],
        operations: [
          {
            id: 'operation',
            displayName: 'Setup operation',
            apply: () => {
              operationCalls.push('called');
            },
          },
        ],
      },
    ]);

    const installed = await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
      attrs: { projectKey: 'project' },
    });

    expect(installed).toHaveLength(1);
    expect(installed[0]).toMatchObject({
      featureId: 'feature',
      targetRoot: tempDir,
      attrs: { projectKey: 'project' },
    });
    expect(await readFile(join(tempDir, 'config.txt'), 'utf-8')).toBe('enabled=true\n');
    expect(operationCalls).toEqual(['called']);
    expect(updateStateSpy).toHaveBeenCalledTimes(1);
    expect(hasUiCall('text', '     Installing Feature...')).toBe(true);
  });

  it('supports feature-specific target routing from a single installer invocation', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    const mainRoot = join(tempDir, 'global');
    const projectRoot = join(tempDir, 'project');
    const integration = registerIntegration<{
      installMain?: boolean;
      installProject?: boolean;
      projectRoot?: string;
    }>(registry, 'installer-feature-routing', [
      {
        id: 'main',
        displayName: 'Main feature',
        isAvailable: ({ options }) => ({ available: options.installMain === true }),
        required: true,
        resources: [
          wholeFile({
            id: 'main-file',
            displayName: 'Main file',
            targetPath: (context) => join(context.targetRoot, 'main.txt'),
            content: 'main\n',
          }),
        ],
      },
      {
        id: 'project',
        displayName: 'Project feature',
        isAvailable: ({ options }) => ({ available: options.installProject === true }),
        required: true,
        targetRoot: ({ options, targetRoot }) => options.projectRoot ?? targetRoot,
        scope: 'project',
        resources: [
          wholeFile({
            id: 'project-file',
            displayName: 'Project file',
            targetPath: (context) => join(context.targetRoot, 'project.txt'),
            content: 'project\n',
          }),
        ],
      },
    ]);

    const installed = await installIntegration({
      registry,
      integrationId: integration.id,
      options: {
        installMain: true,
        installProject: true,
        projectRoot,
      },
      targetRoot: mainRoot,
      scope: 'global',
      console: fake,
    });

    expect(installed).toMatchObject([
      { featureId: 'main', targetRoot: mainRoot, scope: 'global' },
      { featureId: 'project', targetRoot: projectRoot, scope: 'project' },
    ]);
    expect(await readFile(join(mainRoot, 'main.txt'), 'utf-8')).toBe('main\n');
    expect(await readFile(join(projectRoot, 'project.txt'), 'utf-8')).toBe('project\n');
  });

  it('passes resolved dependency metadata to feature resources after dependency installation', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    const dependency: DependencyDeclaration = {
      id: 'shared-binary',
      version: '2',
      installOrUpdate: () => {
        recordDependencyLikeInstaller(state, 'shared-binary', '2', '/opt/sonar/shared-binary');
        return { id: 'shared-binary', version: '2', path: '/opt/sonar/shared-binary' };
      },
      isInstalled: () => false,
      remove: () => {},
    };
    const integration = registerIntegration(registry, 'installer-resolved-dependency', [
      {
        id: 'feature',
        displayName: 'Feature',
        dependencies: [dependency],
        resources: [
          wholeFile({
            id: 'dependency-aware-file',
            displayName: 'Dependency-aware file',
            targetPath: join(tempDir, 'dependency.txt'),
            content: (context) => String(context.resolvedDependencies.get(dependency.id)?.path),
          }),
        ],
      },
    ]);

    await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });

    expect(await readFile(join(tempDir, 'dependency.txt'), 'utf-8')).toBe(
      '/opt/sonar/shared-binary',
    );
    expect(state.dependencies.installed).toMatchObject([
      {
        id: 'shared-binary',
        version: '2',
        path: '/opt/sonar/shared-binary',
      },
    ]);
  });

  it('skips resources that are already applied and keeps their recorded metadata', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    const feature: FeatureDeclaration = {
      id: 'feature',
      displayName: 'Feature',
      resources: [
        wholeFile({
          id: 'file',
          displayName: 'Config file',
          targetPath: join(tempDir, 'config.txt'),
          content: 'enabled=true\n',
        }),
      ],
    };
    const integration = registerIntegration(registry, 'installer-skip-resource', [feature]);

    await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });
    const installed = await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });

    expect(installed[0].resources.some((resource) => resource.id === 'file')).toBe(true);
    expect(hasUiCall('text', '     Config file already installed')).toBe(true);
  });

  it('falls back to the resource id in the skip message when no displayName is set', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    const feature: FeatureDeclaration = {
      id: 'feature',
      displayName: 'Feature',
      resources: [
        wholeFile({
          id: 'unnamed-file',
          targetPath: join(tempDir, 'unnamed.txt'),
          content: 'enabled=true\n',
        }),
      ],
    };
    const integration = registerIntegration(registry, 'installer-skip-unnamed-resource', [feature]);

    await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });
    await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });

    expect(hasUiCall('text', '     unnamed-file already installed')).toBe(true);
  });

  it('falls back to the dependency id in the skip message when no displayName is set', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    const dependency: DependencyDeclaration = {
      id: 'unnamed-binary',
      version: '1',
      installOrUpdate: () => {
        recordDependencyLikeInstaller(state, 'unnamed-binary', '1', '/opt/sonar/unnamed-binary');
        return { id: 'unnamed-binary', version: '1', path: '/opt/sonar/unnamed-binary' };
      },
      isInstalled: () => true,
      remove: () => {},
    };
    const integration = registerIntegration(registry, 'installer-skip-unnamed-dependency', [
      {
        id: 'feature',
        displayName: 'Feature',
        dependencies: [dependency],
        operations: [{ id: 'noop', apply: () => undefined }],
      },
    ]);

    await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });
    await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });

    expect(hasUiCall('text', '     unnamed-binary already installed')).toBe(true);
  });

  it('does not run operations when shouldApply returns false', async () => {
    let called = false;
    const integration = registerIntegration(registry, 'installer-should-apply', [
      {
        id: 'feature',
        displayName: 'Feature',
        operations: [
          {
            id: 'operation',
            displayName: 'Skipped operation',
            shouldApply: () => false,
            apply: () => {
              called = true;
            },
          },
        ],
      },
    ]);

    const installed = await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });

    expect(called).toBe(false);
    expect(installed[0].operations).toEqual([]);
    expect(fake.calls.some((call) => call.args[0] === 'Applied Skipped operation')).toBe(false);
  });

  it('passes install execution mode through installIntegration', async () => {
    let seenExecutionMode: string | undefined;
    let seenAuthToken: string | undefined;
    const integration = registerIntegration(registry, 'installer-execution-mode', [
      {
        id: 'feature',
        displayName: 'Feature',
        operations: [
          {
            id: 'operation',
            shouldApply: (context) => {
              seenExecutionMode = context.executionMode;
              return true;
            },
            apply: (context) => {
              seenAuthToken = context.auth?.token;
            },
          },
        ],
      },
    ]);

    await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
      auth: new ResolvedAuth({
        token: 'test-token',
        serverUrl: 'https://sonarcloud.io',
        connectionType: 'cloud',
        source: 'state',
        orgKey: 'test-org',
      }),
    });

    expect(seenExecutionMode).toBe('install');
    expect(seenAuthToken).toBe('test-token');
  });

  it('throws when the integration is unknown or no feature matches the invocation', async () => {
    const missingError = await catchError(() =>
      installIntegration({
        registry,
        integrationId: 'missing-integration',
        options: {},
        targetRoot: tempDir,
        scope: 'project',
        console: fake,
      }),
    );

    expect(missingError?.message).toBe(
      'Integration declaration is not registered: missing-integration',
    );

    const integration = registerIntegration<{ enabled?: boolean }>(
      registry,
      'installer-no-feature',
      [
        {
          id: 'feature',
          displayName: 'Feature',
          isAvailable: ({ options }) => ({ available: options.enabled === true }),
          required: true,
        },
      ],
    );

    const noFeatureError = await catchError(() =>
      installIntegration({
        registry,
        integrationId: integration.id,
        options: {},
        targetRoot: tempDir,
        scope: 'project',
        console: fake,
      }),
    );

    expect(noFeatureError).toBeInstanceOf(CommandFailedError);
    expect(noFeatureError?.message).toBe('No feature selected for Test Integration');
  });

  it('removes without prompting in an interactive run that has nothing to install', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    const targetPath = join(tempDir, 'config.txt');
    const integration = registerIntegration<{ enabled?: boolean }>(
      registry,
      'installer-removal-only',
      [
        {
          id: 'feature',
          displayName: 'Feature',
          isAvailable: ({ options }) => ({ available: options.enabled === true }),
          resources: [wholeFile({ id: 'file', targetPath, content: 'enabled=true\n' })],
        },
      ],
    );
    const run = (enabled: boolean, nonInteractive: boolean) =>
      installIntegration({
        registry,
        integrationId: integration.id,
        options: { enabled },
        targetRoot: tempDir,
        scope: 'project',
        console: fake,
        nonInteractive,
      });

    await run(true, true);
    expect(await Bun.file(targetPath).exists()).toBe(true);
    fake = new FakeConsole();

    await run(false, false);

    const methods = fake.calls.map((call) => call.method);
    expect(methods).not.toContain('selectPrompt');
    expect(methods).not.toContain('pressAnyKeyPrompt');
    expect(methods).not.toContain('confirmPrompt');
    expect(hasUiCall('text', '     Removing Feature...')).toBe(true);
    expect(await Bun.file(targetPath).exists()).toBe(false);
  });

  it('passes force through the integration context for protected whole files', async () => {
    const targetPath = join(tempDir, 'hook.sh');
    await Bun.write(targetPath, '#!/bin/sh\necho user-defined\n');
    const integration = registerIntegration(registry, 'installer-force', [
      {
        id: 'feature',
        displayName: 'Feature',
        resources: [
          wholeFile({
            id: 'hook',
            displayName: 'pre-commit hook',
            targetPath,
            content: '#!/bin/sh\n# sonar-managed\necho sonar\n',
            executable: true,
            requiresForce: true,
            managedMarker: '# sonar-managed',
          }),
        ],
      },
    ]);

    let forceError: unknown;
    try {
      await installIntegration({
        registry,
        integrationId: integration.id,
        options: {},
        targetRoot: tempDir,
        scope: 'project',
        console: fake,
      });
    } catch (error) {
      forceError = error;
    }
    if (!(forceError instanceof Error)) {
      throw new Error('Expected installIntegration to reject without --force');
    }
    expect(forceError.message).toContain(
      `A different pre-commit hook already exists at ${targetPath}`,
    );

    await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
      force: true,
    });

    expect(await readFile(targetPath, 'utf-8')).toBe('#!/bin/sh\n# sonar-managed\necho sonar\n');
  });

  it('saves features that succeeded before a later feature throws', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    const firstPath = join(tempDir, 'first.txt');
    const integration = registerIntegration(registry, 'installer-partial-save', [
      {
        id: 'first',
        displayName: 'First feature',
        resources: [
          wholeFile({
            id: 'first-file',
            displayName: 'First file',
            targetPath: firstPath,
            content: 'first\n',
          }),
        ],
      },
      {
        id: 'second',
        displayName: 'Second feature',
        operations: [
          {
            id: 'failing-operation',
            apply: () => {
              throw new Error('boom');
            },
          },
        ],
      },
    ]);

    let thrown: unknown;
    try {
      await installIntegration({
        registry,
        integrationId: integration.id,
        options: {},
        targetRoot: tempDir,
        scope: 'project',
        console: fake,
      });
    } catch (error) {
      thrown = error;
    }
    if (!(thrown instanceof Error)) {
      throw new Error('Expected installIntegration to reject');
    }
    expect(thrown.message).toBe('boom');

    expect(await readFile(firstPath, 'utf-8')).toBe('first\n');
    expect(updateStateSpy).toHaveBeenCalledTimes(1);
    expect(state.integrations.installed).toMatchObject([
      {
        integrationId: integration.id,
        features: [{ featureId: 'first' }],
      },
    ]);
  });

  it('keeps dependency records an installer wrote to disk after the snapshot was loaded', async () => {
    const snapshot = getDefaultState('test');
    const disk = getDefaultState('test');
    recordDependencyLikeInstaller(disk, 'installer-binary', '2', '/opt/sonar/installer-binary-2');
    loadStateSpy.mockReturnValueOnce(snapshot).mockReturnValue(disk);
    const integration = registerIntegration(registry, 'installer-dependency-reread', [
      {
        id: 'feature',
        displayName: 'Feature',
        operations: [{ id: 'operation', apply: () => undefined }],
      },
    ]);

    await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });

    expect(updateStateSpy).toHaveBeenCalledTimes(1);
    expect(disk.dependencies.installed).toMatchObject([
      { id: 'installer-binary', version: '2', path: '/opt/sonar/installer-binary-2' },
    ]);
    expect(disk.integrations.installed[0].integrationId).toBe(integration.id);
  });

  it('prints container display name then each active subfeature on a separate indented line', async () => {
    const container: FeatureContainer = {
      id: 'container',
      displayName: 'Container Feature',
      defaultInstallSubfeatureIds: ['subfeature-1', 'subfeature-2'],
      subfeatures: [
        { id: 'subfeature-1', displayName: 'Subfeature One' },
        { id: 'subfeature-2', displayName: 'Subfeature Two' },
      ],
      resources: [
        wholeFile({
          id: 'container-file',
          displayName: 'Container file',
          targetPath: join(tempDir, 'container.txt'),
          content: 'enabled=true\n',
        }),
      ],
    };
    const integration = registerIntegration(registry, 'installer-container-messages', [container]);

    await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });

    expect(hasUiCall('text', '     Installing Container Feature...')).toBe(true);
    expect(hasUiCall('text', '       - Subfeature One')).toBe(true);
    expect(hasUiCall('text', '       - Subfeature Two')).toBe(true);
  });

  it('only lists active subfeatures when some are unavailable', async () => {
    const container: FeatureContainer<{ enableOptional?: boolean }> = {
      id: 'container',
      displayName: 'Container Feature',
      defaultInstallSubfeatureIds: ['subfeature-1'],
      subfeatures: [
        { id: 'subfeature-1', displayName: 'Subfeature One' },
        {
          id: 'subfeature-2',
          displayName: 'Subfeature Two',
          isAvailable: ({ options }) => ({ available: options.enableOptional === true }),
          required: true,
        },
      ],
      resources: [
        wholeFile({
          id: 'container-file',
          displayName: 'Container file',
          targetPath: join(tempDir, 'container.txt'),
          content: 'enabled=true\n',
        }),
      ],
    };
    const integration = registerIntegration<{ enableOptional?: boolean }>(
      registry,
      'installer-container-filtered-subfeatures',
      [container],
    );

    await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });

    expect(hasUiCall('text', '     Installing Container Feature...')).toBe(true);
    expect(hasUiCall('text', '       - Subfeature One')).toBe(true);
    expect(hasUiCall('text', '       - Subfeature Two')).toBe(false);
  });

  it('throws and does not persist state when reading state fails', async () => {
    loadStateSpy.mockImplementationOnce(() => {
      throw new Error('read failed');
    });
    const integration = registerIntegration(registry, 'installer-state-read-failure', [
      {
        id: 'feature',
        displayName: 'Feature',
        operations: [{ id: 'operation', apply: () => undefined }],
      },
    ]);

    const error = await catchError(() =>
      installIntegration({
        registry,
        integrationId: integration.id,
        options: {},
        targetRoot: tempDir,
        scope: 'project',
        console: fake,
      }),
    );

    expect(error?.message).toContain('read failed');
    expect(updateStateSpy).not.toHaveBeenCalled();
  });

  it('warns and continues when writing state fails', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    updateStateSpy.mockImplementation(() => {
      throw new Error('write failed');
    });
    const integration = registerIntegration(registry, 'installer-state-write-failure', [
      {
        id: 'feature',
        displayName: 'Feature',
        operations: [{ id: 'operation', apply: () => undefined }],
      },
    ]);

    const installed = await installIntegration({
      registry,
      integrationId: integration.id,
      options: {},
      targetRoot: tempDir,
      scope: 'project',
      console: fake,
    });

    expect(installed).toEqual([]);
    expect(hasUiCall('warn', 'Failed to update configuration state: write failed')).toBe(true);
  });

  it('applies resources and operations and records state without printing when quiet', async () => {
    const state = getDefaultState('test');
    loadStateSpy.mockReturnValue(state);
    const operationCalls: string[] = [];
    const integration = registerIntegration(registry, 'installer-quiet', [
      {
        id: 'feature',
        displayName: 'Feature',
        resources: [
          wholeFile({
            id: 'file',
            displayName: 'Config file',
            targetPath: join(tempDir, 'config.txt'),
            content: 'enabled=true\n',
          }),
        ],
        operations: [
          {
            id: 'operation',
            displayName: 'Setup operation',
            apply: () => {
              operationCalls.push('called');
            },
          },
        ],
      },
    ]);

    let installedCount = -1;
    const stdout = await captureStdoutAsync(async () => {
      installedCount = (
        await installIntegration({
          registry,
          integrationId: integration.id,
          options: {},
          targetRoot: tempDir,
          scope: 'project',
          console: new QuietConsole(),
          nonInteractive: true,
        })
      ).length;
    });

    expect(installedCount).toBe(1);
    expect(await readFile(join(tempDir, 'config.txt'), 'utf-8')).toBe('enabled=true\n');
    expect(operationCalls).toEqual(['called']);
    expect(updateStateSpy).toHaveBeenCalledTimes(1);
    expect(stdout).toBe('');
  });

  it('warns through a quiet console when writing state fails', async () => {
    const warn = spyOn(logger, 'warn');
    try {
      updateStateSpy.mockImplementation(() => {
        throw new Error('write failed');
      });
      const integration = registerIntegration(registry, 'installer-quiet-state-failure', [
        {
          id: 'feature',
          displayName: 'Feature',
          operations: [{ id: 'operation', apply: () => undefined }],
        },
      ]);

      await installIntegration({
        registry,
        integrationId: integration.id,
        options: {},
        targetRoot: tempDir,
        scope: 'project',
        console: new QuietConsole(),
        nonInteractive: true,
      });

      expect(warn).toHaveBeenCalledWith(
        '[quiet] warn',
        'Failed to update configuration state: write failed',
      );
    } finally {
      warn.mockRestore();
    }
  });
});

/** Mirrors `recordInstalledDependency`, which every binary installer calls for itself. */
function recordDependencyLikeInstaller(
  state: CliState,
  id: string,
  version: string,
  path: string,
): void {
  state.dependencies.installed = [
    ...state.dependencies.installed.filter((entry) => entry.id !== id),
    { id, version, path, updatedAt: new Date().toISOString(), updatedByCliVersion: 'test' },
  ];
}

function hasUiCall(method: string, message: string): boolean {
  return fake.calls.some((call) => call.method === method && call.args[0] === message);
}

/** Catches output written straight to the stream, bypassing the injected console. */
async function captureStdoutAsync(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const spy = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return chunks.join('');
}

async function catchError(fn: () => Promise<unknown>): Promise<Error | undefined> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function registerIntegration<TOptions = Record<string, unknown>>(
  registry: IntegrationRegistry,
  id: string,
  features: FeatureDeclaration<TOptions>[],
): IntegrationDeclaration<TOptions> {
  const integration: IntegrationDeclaration<TOptions> = {
    id,
    displayName: 'Test Integration',
    features,
  };
  registry.register(integration as IntegrationDeclaration);
  return integration;
}
