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

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import {
  ANALYZED_PROJECT_KEY,
  createProject,
  isTemporaryProjectKey,
  stagingConfig,
  temporaryProjectKey,
} from '../../e2e/_common/staging';
import {
  cleanUpStaging,
  selectLeftovers,
  type StagingProject,
} from '../../e2e/_common/staging-cleanup';

const HOUR_MS = 60 * 60 * 1000;
const NOW = Date.now();

function project(key: string, ageHours = 24): StagingProject {
  return { key, createdAt: new Date(NOW - ageHours * HOUR_MS).toISOString() };
}

describe('temporary project keys', () => {
  it.each(['auth', 'never-created', 'list-a'])('recognizes a key built for %s', (label) => {
    expect(isTemporaryProjectKey(temporaryProjectKey(label))).toBe(true);
  });

  const token = 'a'.repeat(32);
  it.each([
    ANALYZED_PROJECT_KEY,
    'techsq-cli-e2e_harbor-existing-project',
    'sonarqube-cli-its-lock-bind',
    'sonarqube-cli-its-init-1839213727',
    'sonarqube-cli-its-tmp-',
    'sonarqube-cli-its-tmp-auth',
    `sonarqube-cli-its-tmp-${token}`,
    `sonarqube-cli-its-tmp-auth-${token.slice(1)}`,
    `sonarqube-cli-its-tmp-auth-${token}-permanent`,
    `permanent-sonarqube-cli-its-tmp-auth-${token}`,
    `sonarqube-cli-its-tmp-auth-${token},${ANALYZED_PROJECT_KEY}`,
    `sonarqube-cli-its-tmp-auth-${token}\n`,
  ])('does not recognize %j', (key) => {
    expect(isTemporaryProjectKey(key)).toBe(false);
  });

  it('refuses to create a project with another key', async () => {
    const failure = await createProject(stagingConfig('eu'), 'sonarqube-cli-its-permanent').catch(
      (error: unknown) => String(error),
    );
    expect(failure).toContain('temporaryProjectKey');
  });
});

describe('selectLeftovers', () => {
  it('selects only old temporary projects', () => {
    const old = temporaryProjectKey('auth');
    const projects = [
      project(old, 3.1),
      project(temporaryProjectKey('auth'), 2.9),
      project(ANALYZED_PROJECT_KEY),
      project('sonarqube-cli-its-lock-bind'),
    ];
    expect(selectLeftovers(projects, NOW)).toEqual([old]);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['a number', NOW - 24 * HOUR_MS],
    ['unreadable', 'yesterday'],
    ['implausibly old', '1970-01-21T19:27:11Z'],
  ])('deletes nothing when a creation date is %s', (_, createdAt) => {
    const unclear = { key: temporaryProjectKey('auth'), createdAt } as unknown as StagingProject;
    const projects = [project(temporaryProjectKey('init')), unclear];
    expect(() => selectLeftovers(projects, NOW)).toThrow('Unexpected creation date');
  });

  it('ignores the creation date of a project that is not temporary', () => {
    expect(selectLeftovers([{ key: ANALYZED_PROJECT_KEY, createdAt: '' }], NOW)).toEqual([]);
  });

  it('deletes nothing when more projects match than expected', () => {
    const projects = Array.from({ length: 51 }, () => project(temporaryProjectKey('auth')));
    expect(selectLeftovers(projects.slice(1), NOW)).toHaveLength(50);
    expect(() => selectLeftovers(projects, NOW)).toThrow('Refusing to delete 51 projects');
  });
});

describe('cleanUpStaging', () => {
  const requests: string[] = [];
  const leftover = temporaryProjectKey('auth');
  let organizationKeys: Record<string, string>;
  let projects: Record<string, (StagingProject & { organizationId: string })[]>;
  let missingFromPage: number;
  let server: ReturnType<typeof Bun.serve>;
  let log: ReturnType<typeof spyOn>;

  beforeEach(() => {
    requests.length = 0;
    missingFromPage = 0;
    organizationKeys = { 'first-org': 'first-org', 'second-org': 'second-org' };
    projects = {
      'first-org-id': [
        { ...project(leftover), organizationId: 'first-org-id' },
        { ...project(ANALYZED_PROJECT_KEY), organizationId: 'first-org-id' },
      ],
      'second-org-id': [],
    };
    log = spyOn(console, 'log').mockImplementation(() => undefined);
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname, searchParams } = new URL(request.url);
        if (pathname === '/organizations/organizations') {
          const requested = searchParams.get('organizationKey') ?? '';
          return Response.json([
            { key: organizationKeys[requested], uuidV4: `${organizationKeys[requested]}-id` },
          ]);
        }
        if (pathname === '/projects/projects') {
          const id = searchParams.get('organizationIds') ?? '';
          requests.push(`list ${id}`);
          const total = projects[id].length + missingFromPage;
          return Response.json({ projects: projects[id], page: { total } });
        }
        requests.push(`${pathname} ${await request.text()}`);
        return new Response(null, { status: 204 });
      },
    });
  });

  afterEach(async () => {
    log.mockRestore();
    await server.stop(true);
  });

  function cleanUp(protectedKeys?: string[]): Promise<void> {
    const url = `http://localhost:${server.port}`;
    return cleanUpStaging(
      {
        ...stagingConfig('eu'),
        token: 'token',
        org: 'first-org',
        secondOrg: 'second-org',
        serverUrl: url,
        apiUrl: url,
      },
      protectedKeys,
    );
  }

  async function failureOf(cleanup: Promise<void>): Promise<string> {
    return cleanup.then(
      () => 'no failure',
      (error: unknown) => String(error),
    );
  }

  it('deletes leftovers by their exact key and only looks at the two e2e organizations', async () => {
    await cleanUp();

    expect(requests).toEqual([
      'list first-org-id',
      `/api/projects/bulk_delete organization=first-org&projects=${leftover}`,
      'list second-org-id',
    ]);
  });

  it('deletes nothing in any organization when a protected key matches the pattern', async () => {
    const protectedKeys = [ANALYZED_PROJECT_KEY, temporaryProjectKey('init')];
    expect(await failureOf(cleanUp(protectedKeys))).toContain('Protected project');
    expect(requests).toEqual([]);
  });

  it('deletes nothing when the server answers with another organization', async () => {
    organizationKeys['first-org'] = 'other-org';
    expect(await failureOf(cleanUp())).toContain('Organization first-org not found');
    expect(requests).toEqual(['list second-org-id']);
  });

  it('deletes nothing when the project list is incomplete', async () => {
    missingFromPage = 1;
    expect(await failureOf(cleanUp())).toContain('Listed only 2 of 3 projects');
    expect(requests).toEqual(['list first-org-id', 'list second-org-id']);
  });

  it('deletes nothing when a listed project belongs to another organization', async () => {
    projects['first-org-id'][1].organizationId = 'other-org-id';
    expect(await failureOf(cleanUp())).toContain('does not belong to first-org');
    expect(requests).toEqual(['list first-org-id', 'list second-org-id']);
  });

  it('still cleans up the second organization when the first one fails', async () => {
    organizationKeys['first-org'] = 'other-org';
    projects['second-org-id'] = [{ ...project(leftover), organizationId: 'second-org-id' }];
    expect(await failureOf(cleanUp())).toContain('Organization first-org not found');
    expect(requests).toEqual([
      'list second-org-id',
      `/api/projects/bulk_delete organization=second-org&projects=${leftover}`,
    ]);
  });

  it('reports the failures of both organizations', async () => {
    organizationKeys = { 'first-org': 'other-org', 'second-org': 'other-org' };
    const failure = await failureOf(cleanUp());
    expect(failure).toContain('Organization first-org not found');
    expect(failure).toContain('Organization second-org not found');
  });
});
