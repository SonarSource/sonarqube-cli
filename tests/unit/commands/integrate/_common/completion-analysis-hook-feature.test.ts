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

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { createCompletionAnalysisHookSubfeature } from '@/commands/integrate/_common/features/completion-analysis-hook-feature.ts';
import type { IntegrationContext } from '@/core/framework/features';

import { FakeConsole } from '../../../../_common/fake-console.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'turn-start-feature-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('completion turn-start configuration', () => {
  it('does not infer turn-start support from an agent name', () => {
    const feature = createCompletionAnalysisHookSubfeature({
      agent: 'claude',
      configDir: '.agent',
      settingsPath: () => join(root, 'settings.json'),
    });
    expect(feature.resources?.some(({ id }) => id.includes('turn-start'))).toBe(false);
  });
  it('uses the supplied agent and event when turn-start is enabled', async () => {
    const feature = createCompletionAnalysisHookSubfeature({
      agent: 'codex',
      configDir: '.agent',
      settingsPath: () => join(root, 'settings.json'),
      turnStart: { eventType: 'PromptSubmitted' },
    });
    const context: IntegrationContext = {
      targetRoot: root,
      scope: 'global',
      attrs: {},
      state: {} as never,
      executionMode: 'install',
      console: new FakeConsole(),
      resolvedDependencies: new Map(),
    };
    const resources = feature.resources!.filter(({ id }) => id.includes('turn-start'));
    expect(resources).toHaveLength(2);
    const script = await resources[0].apply(context);
    await resources[1].apply(context);
    expect(readFileSync(script.path!, 'utf8')).toContain(
      'sonar hook agent-turn-start --agent codex',
    );
    expect(
      JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')).hooks.PromptSubmitted,
    ).toBeDefined();
  });
});
