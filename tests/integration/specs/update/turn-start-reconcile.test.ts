/*
 * SonarQube CLI
 * Copyright (C) 2026 SonarSource Sàrl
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

import { rmSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'bun:test';

import type { CliState } from '@/core/state/state.ts';

import { POST_UPDATE_TRIGGER_COMMAND } from '../../../_common/isolated-cli-env.js';
import { hookScriptName, TestHarness } from '../../harness';

let harness: TestHarness;
afterEach(async () => {
  await harness?.dispose();
});

describe('Claude turn-start reconciliation', () => {
  it('adds the required turn-start hook to an existing completion feature and preserves user hooks', async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled().withContextAugmentationBinaryInstalled();
    const server = await harness
      .newFakeServer()
      .withAuthToken('cloud-token')
      .withOrganizations([{ key: 'my-org', name: 'My Org' }])
      .withVortexEntitlement('my-org', 'test-uuid-1234')
      .withProject('project')
      .start();
    const serverUrl = server.baseUrl();
    harness.withAuth(serverUrl, 'cloud-token', 'my-org');
    harness.cwd.writeFile('sonar-project.properties', 'sonar.projectKey=project');
    const extraEnv = {
      SONARQUBE_CLI_SONARCLOUD_URL: serverUrl,
      SONARQUBE_CLI_SONARCLOUD_API_URL: serverUrl,
    };
    const installed = await harness.run('integrate claude --non-interactive', { extraEnv });
    expect(installed.exitCode).toBe(0);
    const settingsFile = harness.userHome.file('.claude', 'settings.json');
    const settings = settingsFile.asJson();
    const userHook = { hooks: [{ type: 'command', command: 'user-prompt-hook' }] };
    settings.hooks.UserPromptSubmit = [userHook];
    harness.userHome.writeFile('.claude/settings.json', JSON.stringify(settings));
    rmSync(
      harness.userHome.file(
        '.claude',
        'hooks',
        'sonar-turn-start',
        'build-scripts',
        hookScriptName('turn-start'),
      ).path,
    );
    const state = harness.stateJsonFile.asJson() as CliState;
    state.config.cliVersion = '1.13.1';
    const completion = state.integrations.installed
      .flatMap((i) => i.features)
      .flatMap((f) => f.subfeatures ?? [])
      .find((f) => f.featureId === 'completion-analysis-hook')!;
    expect(completion).toBeDefined();
    completion.resources = completion.resources!.filter((r) => !r.id.includes('turn-start'));
    harness.state().withRawState(JSON.stringify(state));
    const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND, { extraEnv });
    expect(result.exitCode).toBe(0);
    const updated = settingsFile.asJson();
    expect(updated.hooks.UserPromptSubmit).toContainEqual(userHook);
    expect(
      updated.hooks.UserPromptSubmit.some((entry: { hooks: { command: string }[] }) =>
        entry.hooks.some((hook) => hook.command.includes('sonar-turn-start')),
      ),
    ).toBe(true);
    expect(updated.hooks.Stop).toBeDefined();
    expect(
      harness.userHome
        .file('.claude', 'hooks', 'sonar-turn-start', 'build-scripts', hookScriptName('turn-start'))
        .asText(),
    ).toContain('sonar hook agent-turn-start --agent claude');
  }, 30000);
});
