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

import { join, resolve } from 'node:path';

import { describe, expect, it } from 'bun:test';

import { VORTEX_FEATURE_ID } from '@/commands/integrate/_common/vortex.ts';
import {
  openCodeConfigDir,
  openCodeIntegration,
  resolveOpenCodeAgentsMdPath,
  resolveOpenCodeCagSkillPath,
  resolveOpenCodeMcpConfigPath,
  resolveOpenCodeSecretsPluginPath,
  resolveOpenCodeSqaaPluginPath,
} from '@/commands/integrate/opencode/declaration.ts';
import type { IntegrationContext } from '@/core/framework/features';
import { isFeatureContainer } from '@/core/framework/features/types.ts';

import { FakeConsole } from '../../../../_common/fake-console.ts';
import { restoreEnv } from '../../../../_common/isolated-cli-env.ts';

function fakeContext(scope: IntegrationContext['scope'], targetRoot: string): IntegrationContext {
  return {
    targetRoot,
    scope,
    attrs: {},
    state: {} as never,
    executionMode: 'install',
    console: new FakeConsole(),
    resolvedDependencies: new Map(),
  };
}

describe('resolveOpenCodeSecretsPluginPath', () => {
  it('writes to ~/.config/opencode/plugins for the global scope', () => {
    expect(resolveOpenCodeSecretsPluginPath(fakeContext('global', '/home/jonathan'))).toBe(
      join('/home/jonathan', '.config', 'opencode', 'plugins', 'sonar-secrets.ts'),
    );
  });

  it('writes to <project>/.opencode/plugins for the project scope', () => {
    expect(resolveOpenCodeSecretsPluginPath(fakeContext('project', '/project/root'))).toBe(
      join('/project/root', '.opencode', 'plugins', 'sonar-secrets.ts'),
    );
  });
});

describe('resolveOpenCodeSqaaPluginPath', () => {
  it('writes next to the secrets plugin for the global scope', () => {
    expect(resolveOpenCodeSqaaPluginPath(fakeContext('global', '/home/jonathan'))).toBe(
      join('/home/jonathan', '.config', 'opencode', 'plugins', 'sonar-sqaa.ts'),
    );
  });

  it('writes to <project>/.opencode/plugins for the project scope', () => {
    expect(resolveOpenCodeSqaaPluginPath(fakeContext('project', '/project/root'))).toBe(
      join('/project/root', '.opencode', 'plugins', 'sonar-sqaa.ts'),
    );
  });
});

describe('resolveOpenCodeCagSkillPath', () => {
  it('writes ~/.config/opencode/skills/<name>/SKILL.md for the global scope', () => {
    expect(resolveOpenCodeCagSkillPath(fakeContext('global', '/home/jonathan'))).toBe(
      join(
        '/home/jonathan',
        '.config',
        'opencode',
        'skills',
        'sonar-context-augmentation',
        'SKILL.md',
      ),
    );
  });

  it('writes <project>/.opencode/skills/<name>/SKILL.md for the project scope', () => {
    expect(resolveOpenCodeCagSkillPath(fakeContext('project', '/project/root'))).toBe(
      join('/project/root', '.opencode', 'skills', 'sonar-context-augmentation', 'SKILL.md'),
    );
  });
});

describe('resolveOpenCodeAgentsMdPath', () => {
  it('writes ~/.config/opencode/AGENTS.md for the global scope', () => {
    expect(resolveOpenCodeAgentsMdPath(fakeContext('global', '/home/jonathan'))).toBe(
      join('/home/jonathan', '.config', 'opencode', 'AGENTS.md'),
    );
  });

  it('writes <project>/AGENTS.md for the project scope', () => {
    expect(resolveOpenCodeAgentsMdPath(fakeContext('project', '/project/root'))).toBe(
      join('/project/root', 'AGENTS.md'),
    );
  });
});

describe('resolveOpenCodeMcpConfigPath', () => {
  it('writes to <project>/opencode.json for the project scope', () => {
    expect(resolveOpenCodeMcpConfigPath(fakeContext('project', '/project/root'))).toBe(
      join('/project/root', 'opencode.json'),
    );
  });
});

describe('relocated OpenCode configuration', () => {
  it('honours OPENCODE_CONFIG_DIR and OPENCODE_CONFIG for global scope while keeping project scope unchanged', () => {
    const prevDir = process.env.OPENCODE_CONFIG_DIR;
    const prevFile = process.env.OPENCODE_CONFIG;
    const expectedDir = resolve('/custom/opencode dir');
    const expectedFile = resolve('/custom/my-oc.json');
    process.env.OPENCODE_CONFIG_DIR = '/custom/opencode dir';
    process.env.OPENCODE_CONFIG = '/custom/my-oc.json';
    try {
      expect(resolveOpenCodeSecretsPluginPath(fakeContext('global', '/home/jonathan'))).toBe(
        join(expectedDir, 'plugins', 'sonar-secrets.ts'),
      );
      expect(resolveOpenCodeCagSkillPath(fakeContext('global', '/home/jonathan'))).toBe(
        join(expectedDir, 'skills', 'sonar-context-augmentation', 'SKILL.md'),
      );
      expect(resolveOpenCodeAgentsMdPath(fakeContext('global', '/home/jonathan'))).toBe(
        join(expectedDir, 'AGENTS.md'),
      );
      expect(resolveOpenCodeMcpConfigPath(fakeContext('global', '/home/jonathan'))).toBe(
        expectedFile,
      );
      expect(resolveOpenCodeSecretsPluginPath(fakeContext('project', '/project/root'))).toBe(
        join('/project/root', '.opencode', 'plugins', 'sonar-secrets.ts'),
      );
      expect(resolveOpenCodeMcpConfigPath(fakeContext('project', '/project/root'))).toBe(
        join('/project/root', 'opencode.json'),
      );
    } finally {
      restoreEnv('OPENCODE_CONFIG_DIR', prevDir);
      restoreEnv('OPENCODE_CONFIG', prevFile);
    }
  });

  it('preserves recorded OpenCode paths on update from attrs or recorded resources', () => {
    const home = resolve('/home/jonathan');
    const recordedDir = resolve('/recorded/oc');
    const fromPlugin = resolve('/from-plugin');
    const fromSkill = resolve('/from-skill');
    const fromAgentsMd = resolve('/from-agents');
    const recordedMcp = resolve('/recorded/custom.json');
    const fromMcp = resolve('/from-mcp/my-config.json');
    const recordedMeta = {
      updatedByCliVersion: '1.15.0',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const updateBase: IntegrationContext = {
      ...fakeContext('global', home),
      executionMode: 'update',
    };
    expect(openCodeConfigDir({ ...updateBase, attrs: { openCodeConfigDir: recordedDir } })).toBe(
      recordedDir,
    );
    expect(
      openCodeConfigDir({
        ...updateBase,
        recordedResources: [
          {
            id: 'opencode-secrets-plugin',
            resourceType: 'whole-file',
            path: join(fromPlugin, 'plugins', 'sonar-secrets.ts'),
            ...recordedMeta,
          },
        ],
      }),
    ).toBe(fromPlugin);
    expect(
      openCodeConfigDir({
        ...updateBase,
        recordedResources: [
          {
            id: 'context-augmentation-skill',
            resourceType: 'whole-file',
            path: join(fromSkill, 'skills', 'sonar-context-augmentation', 'SKILL.md'),
            ...recordedMeta,
          },
        ],
      }),
    ).toBe(fromSkill);
    expect(
      openCodeConfigDir({
        ...updateBase,
        recordedResources: [
          {
            id: 'sqaa-instructions-file',
            resourceType: 'text-snippet',
            path: join(fromAgentsMd, 'AGENTS.md'),
            ...recordedMeta,
          },
        ],
      }),
    ).toBe(fromAgentsMd);
    expect(openCodeConfigDir(updateBase)).toBe(join(home, '.config', 'opencode'));

    expect(
      resolveOpenCodeMcpConfigPath({
        ...updateBase,
        attrs: { openCodeMcpFile: recordedMcp },
      }),
    ).toBe(recordedMcp);
    expect(
      resolveOpenCodeMcpConfigPath({
        ...updateBase,
        recordedResources: [
          {
            id: 'mcp-config',
            resourceType: 'json-patch',
            path: fromMcp,
            ...recordedMeta,
          },
        ],
      }),
    ).toBe(fromMcp);
    expect(resolveOpenCodeMcpConfigPath(updateBase)).toBe(
      join(home, '.config', 'opencode', 'opencode.json'),
    );
  });
});

describe('openCodeIntegration', () => {
  it('declares the Secrets detection feature backed by the sonar-secrets binary', () => {
    expect(openCodeIntegration.id).toBe('opencode');

    const feature = openCodeIntegration.features.find(
      (candidate) => candidate.id === 'secrets-detection',
    );
    expect(feature?.dependencies).toHaveLength(1);
    expect(feature?.resources).toHaveLength(1);
  });

  it('declares the shared Vortex container with the SQAA plugin and the CAG skill as subfeatures', () => {
    const feature = openCodeIntegration.features.find(
      (candidate) => candidate.id === VORTEX_FEATURE_ID,
    );
    if (!feature || !isFeatureContainer(feature)) {
      throw new Error('Vortex container is not declared');
    }

    expect(feature.subfeatures.map((subfeature) => subfeature.id)).toEqual([
      'sonar-sqaa-hook',
      'context-augmentation',
    ]);
    const [sqaaHook, contextAugmentation] = feature.subfeatures;
    expect(sqaaHook.dependencies).toBeUndefined();
    expect(sqaaHook.resources).toHaveLength(1);
    expect(contextAugmentation.dependencies).toHaveLength(1);
    expect(contextAugmentation.resources).toHaveLength(2);
    expect(contextAugmentation.operations).toBeUndefined();
  });
});
