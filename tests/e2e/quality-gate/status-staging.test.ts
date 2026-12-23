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

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../integration/harness';
import {
  ANALYZED_PROJECT_KEY,
  createProject,
  deleteProject,
  stagingConfig,
  uniqueProjectKey,
} from '../_common/staging';

const cfg = stagingConfig('eu');

describe.skipIf(!cfg.hasCredentials)('quality-gate status against EU staging (e2e)', () => {
  let harness: TestHarness;
  beforeEach(async () => {
    harness = await TestHarness.create();
  });
  afterEach(async () => {
    await harness?.dispose();
  });

  function status(project: string) {
    return harness.run(`quality-gate status --project ${project} --format json`, {
      extraEnv: cfg.cliEnv,
    });
  }

  it('reports a passing gate for the analyzed project', async () => {
    const result = await status(ANALYZED_PROJECT_KEY);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      qualityGate: { project: ANALYZED_PROJECT_KEY, status: 'OK' },
    });
  }, 30000);

  it('reports NOT_COMPUTED before the first analysis', async () => {
    const project = uniqueProjectKey('sonarqube-cli-its-gate');
    await createProject(cfg, project);
    try {
      const result = await status(project);
      expect(result.exitCode, result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        qualityGate: { project, status: 'NOT_COMPUTED', conditions: [] },
      });
    } finally {
      await deleteProject(cfg, project).catch((err) => {
        console.warn(`[quality-gate-staging] teardown failed for project ${project}: ${err}`);
      });
    }
  }, 60000);
});
