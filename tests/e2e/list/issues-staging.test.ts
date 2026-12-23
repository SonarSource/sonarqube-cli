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
import { ANALYZED_PROJECT_KEY, stagingConfig } from '../_common/staging';

const cfg = stagingConfig('eu');

describe.skipIf(!cfg.hasCredentials)('list issues against EU staging (e2e)', () => {
  let harness: TestHarness;
  beforeEach(async () => {
    harness = await TestHarness.create();
  });
  afterEach(async () => {
    await harness?.dispose();
  });

  async function listIssues(options = '') {
    const result = await harness.run(
      `list issues --project ${ANALYZED_PROJECT_KEY} --format json${options}`,
      { extraEnv: cfg.cliEnv },
    );
    expect(result.exitCode, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as {
      total: number;
      issues: Array<{
        rule: string;
        component: string;
        line: number;
        issueStatus: string;
        severity: string;
      }>;
    };
  }

  it('excludes the accepted issue by default', async () => {
    const { total, issues } = await listIssues();
    expect(total).toBe(2);
    expect(issues.map((issue) => issue.rule).sort()).toEqual(['python:S1763', 'python:S3516']);
    expect(issues.find((issue) => issue.rule === 'python:S1763')).toMatchObject({
      component: `${ANALYZED_PROJECT_KEY}:src/sample.py`,
      line: 4,
    });
  }, 30000);

  it('lists the accepted issue when explicitly requested', async () => {
    expect(await listIssues(' --statuses ACCEPTED')).toMatchObject({
      total: 1,
      issues: [{ rule: 'python:S3923', issueStatus: 'ACCEPTED', line: 8 }],
    });
  }, 30000);

  it('returns only the blocker when filtered by severity', async () => {
    expect(await listIssues(' --severities BLOCKER')).toMatchObject({
      total: 1,
      issues: [{ rule: 'python:S3516', severity: 'BLOCKER' }],
    });
  }, 30000);
});
