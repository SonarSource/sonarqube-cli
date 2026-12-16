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

import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import { ImportApiClient } from '@/commands/import/import-api.ts';
import { ImportProgress } from '@/commands/import/import-progress.ts';
import { SONARCLOUD_URL } from '@/core/config-constants.ts';
import { SonarHttpClient } from '@/core/server/http-client.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';
import { mockFetch } from '../../helpers/mock-fetch.ts';

describe('ImportApiClient.importRepository', () => {
  let fetchSpy: ReturnType<typeof spyOn>;

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  function client(): ImportApiClient {
    return new ImportApiClient(new SonarHttpClient(SONARCLOUD_URL, 'token'));
  }

  it('resolves to the key of the provisioned project', async () => {
    fetchSpy = mockFetch({ projects: [{ projectKey: 'org_repository' }] });

    expect(await client().importRepository('org', 'install-key')).toEqual({
      projectKey: 'org_repository',
      automaticAnalysis: 'unknown',
    });
  });

  it('reports an unknown eligibility when the response has no boolean verdict', async () => {
    fetchSpy = mockFetch({});
    expect(await client().requestAutoscanEligibility('project')).toBe('unknown');
  });

  it.each([
    [true, 'eligible'],
    [false, 'ineligible'],
  ] as const)('returns autoscan eligibility %s as %s', async (eligible, expected) => {
    fetchSpy = mockFetch({ eligible });
    expect(await client().requestAutoscanEligibility('project')).toBe(expected);
  });

  it('reports an unknown eligibility when the autoscan request fails', async () => {
    fetchSpy = mockFetch({ errors: [{ msg: 'unavailable' }] }, { status: 503 });
    expect(await client().requestAutoscanEligibility('project')).toBe('unknown');
  });

  it('keeps all refusal details in one TTY progress row across redraws', async () => {
    const summary = 'Could not provision some of the projects (0/1)';
    const detail = 'repository: A project with this key already exists';
    fetchSpy = mockFetch(
      { errors: [{ msg: summary }, { msg: detail }, { msg: detail }] },
      { status: 400 },
    );
    const error: unknown = await client()
      .provisionProject('org', 'install-key')
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);

    const chunks: string[] = [];
    const stdout = spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      const progress = new ImportProgress({ console: new FakeConsole(), isTTY: true });
      progress.setTotal(2);
      progress.addRepos(['repository', 'other']);
      progress.update('repository', 'failed', (error as Error).message);
      progress.update('other', 'done');
    } finally {
      stdout.mockRestore();
    }

    const failureRows = chunks
      .flatMap((chunk) => chunk.split('\n'))
      .filter((line) => line.includes(summary));
    expect(failureRows).toHaveLength(2);
    for (const row of failureRows) {
      expect(row).toContain(`${summary}; ${detail}`);
      expect(row.split(detail)).toHaveLength(2);
    }
  });

  it('rejects when the server provisioned no project', async () => {
    fetchSpy = mockFetch({ projects: [] });

    // eslint-disable-next-line @typescript-eslint/await-thenable
    await expect(client().importRepository('org', 'install-key')).rejects.toThrow(
      'provision_projects returned no project',
    );
  });
});
