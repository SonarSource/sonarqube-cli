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

import { expect } from 'bun:test';

import type { TestHarness } from '../../integration/harness';
import { initGitRepo } from '../../integration/specs/hook/git-test-helpers.ts';
import { ANALYZED_PROJECT_KEY, stagingConfig } from './staging';

export const vortexStaging = stagingConfig('eu');

export const EDITED_FILE = 'src/sample.py';

export const CODE_WITH_ISSUE = `def calculate_total(price):
    return price + 5
    print("unreachable")
`;

/** Matches a JSON-encoded model request. The issue already on the staging project is on line 4. */
export const EXPECTED_FINDING = /line 3 [^\\]*python:S1763/;

export async function integrateWithVortex(harness: TestHarness, agent: 'claude' | 'codex') {
  // Without a commit the Stop hook skips analysis, so only PostToolUse can deliver the finding.
  initGitRepo(harness.cwd.path);
  harness.cwd.writeFile(
    'sonar-project.properties',
    `sonar.projectKey=${ANALYZED_PROJECT_KEY}\nsonar.organization=${vortexStaging.org}\n`,
  );
  await harness.withCliInPath().newFakeBinariesServer().start();
  const result = await harness.run(`integrate ${agent} --non-interactive`, {
    extraEnv: vortexStaging.cliEnv,
    timeoutMs: 90_000,
  });
  expect(result.exitCode, result.stderr).toBe(0);

  // Its context requires shell queries before any edit, and a model without a shell may refuse to edit.
  removeSessionStartHook(harness, agent);
}

function removeSessionStartHook(harness: TestHarness, agent: 'claude' | 'codex') {
  const configPath = agent === 'claude' ? '.claude/settings.json' : '.codex/hooks.json';
  const config = harness.userHome.file(configPath).asJson() as { hooks: Record<string, unknown> };
  expect(config.hooks).toHaveProperty('SessionStart');
  delete config.hooks.SessionStart;
  harness.userHome.writeFile(configPath, JSON.stringify(config));
}
