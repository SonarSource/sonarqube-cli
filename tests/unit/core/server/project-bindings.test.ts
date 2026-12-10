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

import { SONARCLOUD_API_URL, SONARCLOUD_URL } from '@/core/config-constants.ts';
import { SonarHttpClient } from '@/core/server/http-client.ts';
import { type DopSetting, ProjectBindingsClient } from '@/core/server/project-bindings.ts';

import { lastFetchUrl, mockFetch } from '../../helpers/mock-fetch.ts';

const SERVER_URL = 'https://sonarqube.example.com';
const TOKEN = 'squ_test_token';

function okJsonResponse(body: unknown): Response {
  const payload = JSON.stringify(body);
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers(),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(payload),
  } as Response;
}

/** The URL a mocked `fetch` was called with, whatever form it took. */
function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

describe('ProjectBindingsClient', () => {
  let client: ProjectBindingsClient;
  let fetchSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    client = new ProjectBindingsClient(new SonarHttpClient(SERVER_URL, TOKEN));
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  describe('getProjectKeyByGitRemote', () => {
    const remoteUrl = 'https://github.com/foo/bar.git';

    it('returns projectKey from SQS project-bindings API', async () => {
      fetchSpy = mockFetch({
        projectBindings: [{ projectId: 'proj:123', projectKey: 'my-project' }],
      });
      const key = await client.getProjectKeyByGitRemote(remoteUrl).orThrow();
      expect(key).toBe('my-project');
      expect(lastFetchUrl(fetchSpy)).toBe(
        `${SERVER_URL}/api/v2/dop-translation/project-bindings?repositoryUrl=${encodeURIComponent(remoteUrl)}&pageIndex=1&pageSize=500`,
      );
    });

    it('returns null when SQS has no bindings', async () => {
      fetchSpy = mockFetch({ projectBindings: [] });
      expect(await client.getProjectKeyByGitRemote(remoteUrl).orThrow()).toBeNull();
    });

    it('returns undefined when SQS has multiple bindings', async () => {
      fetchSpy = mockFetch({
        projectBindings: [
          { projectId: 'proj:1', projectKey: 'project-a' },
          { projectId: 'proj:2', projectKey: 'project-b' },
        ],
      });
      expect(await client.getProjectKeyByGitRemote(remoteUrl).orThrow()).toBeUndefined();
    });

    it('strips embedded credentials from the remote before calling SQS', async () => {
      const remoteWithCredentials = 'https://user:token@github.com/foo/bar.git';
      const sanitizedRemote = 'https://github.com/foo/bar.git';
      fetchSpy = mockFetch({
        projectBindings: [{ projectId: 'proj:123', projectKey: 'my-project' }],
      });
      const key = await client.getProjectKeyByGitRemote(remoteWithCredentials).orThrow();
      expect(key).toBe('my-project');
      expect(lastFetchUrl(fetchSpy)).toBe(
        `${SERVER_URL}/api/v2/dop-translation/project-bindings?repositoryUrl=${encodeURIComponent(sanitizedRemote)}&pageIndex=1&pageSize=500`,
      );
    });

    it('returns undefined when SQS project-bindings request fails', async () => {
      fetchSpy = mockFetch({ message: 'not found' }, { ok: false, status: 404 });
      expect(await client.getProjectKeyByGitRemote(remoteUrl).orThrow()).toBeUndefined();
    });

    it('returns undefined when SQS binding has no projectKey', async () => {
      fetchSpy = mockFetch({
        projectBindings: [{ projectId: 'proj:123', projectKey: '' }],
      });
      expect(await client.getProjectKeyByGitRemote(remoteUrl).orThrow()).toBeUndefined();
    });

    it('resolves SonarCloud project key via bindings then search_projects', async () => {
      const cloudClient = new ProjectBindingsClient(new SonarHttpClient(SONARCLOUD_URL, TOKEN));
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(okJsonResponse({ bindings: [{ projectId: 'proj:abc' }] }))
        .mockResolvedValueOnce(
          okJsonResponse({
            components: [{ key: 'cloud-project-key', name: 'Cloud Project' }],
          }),
        );

      const key = await cloudClient.getProjectKeyByGitRemote(remoteUrl, 'my-org').orThrow();
      expect(key).toBe('cloud-project-key');
      expect((fetchSpy.mock.calls[0][0] as URL).toString()).toBe(
        `${SONARCLOUD_API_URL}/dop-translation/project-bindings?url=${encodeURIComponent(remoteUrl)}`,
      );
      expect((fetchSpy.mock.calls[1][0] as URL).toString()).toContain(
        '/api/components/search_projects?',
      );
      expect((fetchSpy.mock.calls[1][0] as URL).toString()).toContain('organization=my-org');
      expect((fetchSpy.mock.calls[1][0] as URL).toString()).toContain('projectIds=proj%3Aabc');
    });

    it('returns undefined on SonarCloud when organization is missing', async () => {
      const cloudClient = new ProjectBindingsClient(new SonarHttpClient(SONARCLOUD_URL, TOKEN));
      fetchSpy = mockFetch({ bindings: [{ projectId: 'proj:abc' }] });
      expect(await cloudClient.getProjectKeyByGitRemote(remoteUrl).orThrow()).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('returns undefined when SonarCloud binds several projects of the organization', async () => {
      const cloudClient = new ProjectBindingsClient(new SonarHttpClient(SONARCLOUD_URL, TOKEN));
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          okJsonResponse({ bindings: [{ projectId: 'proj:a' }, { projectId: 'proj:b' }] }),
        )
        .mockResolvedValueOnce(okJsonResponse({ components: [{ key: 'a' }, { key: 'b' }] }));
      expect(
        await cloudClient.getProjectKeyByGitRemote(remoteUrl, 'my-org').orThrow(),
      ).toBeUndefined();
    });

    it('strips embedded credentials from the remote before calling SonarCloud', async () => {
      const cloudClient = new ProjectBindingsClient(new SonarHttpClient(SONARCLOUD_URL, TOKEN));
      const remoteWithCredentials = 'https://user:token@github.com/foo/bar.git';
      const sanitizedRemote = 'https://github.com/foo/bar.git';
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(okJsonResponse({ bindings: [{ projectId: 'proj:abc' }] }))
        .mockResolvedValueOnce(
          okJsonResponse({
            components: [{ key: 'cloud-project-key', name: 'Cloud Project' }],
          }),
        );

      const key = await cloudClient
        .getProjectKeyByGitRemote(remoteWithCredentials, 'my-org')
        .orThrow();
      expect(key).toBe('cloud-project-key');
      expect((fetchSpy.mock.calls[0][0] as URL).toString()).toBe(
        `${SONARCLOUD_API_URL}/dop-translation/project-bindings?url=${encodeURIComponent(sanitizedRemote)}`,
      );
    });

    it('returns undefined when SonarCloud project-bindings request fails', async () => {
      const cloudClient = new ProjectBindingsClient(new SonarHttpClient(SONARCLOUD_URL, TOKEN));
      fetchSpy = mockFetch({ message: 'not found' }, { ok: false, status: 404 });
      expect(
        await cloudClient.getProjectKeyByGitRemote(remoteUrl, 'my-org').orThrow(),
      ).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('returns undefined when SonarCloud search_projects request fails', async () => {
      const cloudClient = new ProjectBindingsClient(new SonarHttpClient(SONARCLOUD_URL, TOKEN));
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(okJsonResponse({ bindings: [{ projectId: 'proj:abc' }] }))
        .mockResolvedValueOnce({
          ok: false,
          status: 403,
          statusText: 'Forbidden',
          json: () => Promise.resolve({ message: 'Insufficient privileges' }),
        } as Response);

      expect(
        await cloudClient.getProjectKeyByGitRemote(remoteUrl, 'my-org').orThrow(),
      ).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('returns undefined when SonarCloud search_projects omits components', async () => {
      const cloudClient = new ProjectBindingsClient(new SonarHttpClient(SONARCLOUD_URL, TOKEN));
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(okJsonResponse({ bindings: [{ projectId: 'proj:abc' }] }))
        .mockResolvedValueOnce(okJsonResponse({}));

      expect(
        await cloudClient.getProjectKeyByGitRemote(remoteUrl, 'my-org').orThrow(),
      ).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('resolveGitRemoteBinding', () => {
    const remoteUrl = 'https://github.com/foo/bar.git';
    let cloudClient: ProjectBindingsClient;

    beforeEach(() => {
      cloudClient = new ProjectBindingsClient(new SonarHttpClient(SONARCLOUD_URL, TOKEN));
    });

    function mockCloudBinding(searchResponse: Response) {
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(okJsonResponse({ bindings: [{ projectId: 'proj:abc' }] }))
        .mockResolvedValueOnce(searchResponse);
    }

    it('is in-org when the organization contains the bound project', async () => {
      mockCloudBinding(okJsonResponse({ components: [{ key: 'cloud-project-key' }] }));
      expect(await cloudClient.resolveGitRemoteBinding(remoteUrl, 'my-org').orThrow()).toEqual({
        kind: 'in-org',
        projectKey: 'cloud-project-key',
      });
    });

    it('is other-org when the bound project is not in the organization', async () => {
      mockCloudBinding(okJsonResponse({ components: [] }));
      expect(await cloudClient.resolveGitRemoteBinding(remoteUrl, 'my-org').orThrow()).toEqual({
        kind: 'other-org',
      });
    });

    it('is unknown, not other-org, when search_projects returns no components array', async () => {
      mockCloudBinding(okJsonResponse({}));
      expect(await cloudClient.resolveGitRemoteBinding(remoteUrl, 'my-org').orThrow()).toEqual({
        kind: 'unknown',
      });
    });

    it('is unbound when SonarCloud has no binding for the remote', async () => {
      fetchSpy = mockFetch({ bindings: [] });
      expect(await cloudClient.resolveGitRemoteBinding(remoteUrl, 'my-org').orThrow()).toEqual({
        kind: 'unbound',
      });
    });

    it('is unknown on SonarCloud when the organization is missing', async () => {
      fetchSpy = mockFetch({ bindings: [{ projectId: 'proj:abc' }] });
      expect(await cloudClient.resolveGitRemoteBinding(remoteUrl).orThrow()).toEqual({
        kind: 'unknown',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('is several when SonarCloud binds several projects of the organization', async () => {
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          okJsonResponse({ bindings: [{ projectId: 'proj:a' }, { projectId: 'proj:b' }] }),
        )
        .mockResolvedValueOnce(okJsonResponse({ components: [{ key: 'web' }, { key: 'api' }] }));
      expect(await cloudClient.resolveGitRemoteBinding(remoteUrl, 'my-org').orThrow()).toEqual({
        kind: 'several',
        projectKeys: ['web', 'api'],
      });
      const searchUrl = new URL(String(fetchSpy.mock.calls[1][0]));
      expect(searchUrl.searchParams.get('projectIds')).toBe('proj:a,proj:b');
      expect(searchUrl.searchParams.get('organization')).toBe('my-org');
    });

    it('is in-org when only one of several SonarCloud bindings is in the organization', async () => {
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          okJsonResponse({ bindings: [{ projectId: 'proj:a' }, { projectId: 'proj:b' }] }),
        )
        .mockResolvedValueOnce(okJsonResponse({ components: [{ key: 'web' }] }));
      expect(await cloudClient.resolveGitRemoteBinding(remoteUrl, 'my-org').orThrow()).toEqual({
        kind: 'in-org',
        projectKey: 'web',
      });
    });

    it('is several on SonarQube Server when the remote is bound to several projects', async () => {
      fetchSpy = mockFetch({
        projectBindings: [
          { projectId: 'proj:1', projectKey: 'project-a' },
          { projectId: 'proj:2', projectKey: 'project-b' },
        ],
      });
      expect(await client.resolveGitRemoteBinding(remoteUrl).orThrow()).toEqual({
        kind: 'several',
        projectKeys: ['project-a', 'project-b'],
      });
    });

    it('reads every page of SonarQube Server bindings for a large monorepo', async () => {
      const firstPage = Array.from({ length: 500 }, (_, i) => ({
        projectId: `id-${i}`,
        projectKey: `key-${i}`,
      }));
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          okJsonResponse({
            projectBindings: firstPage,
            page: { pageIndex: 1, pageSize: 500, total: 501 },
          }),
        )
        .mockResolvedValueOnce(
          okJsonResponse({
            projectBindings: [{ projectId: 'id-500', projectKey: 'key-500' }],
            page: { pageIndex: 2, pageSize: 500, total: 501 },
          }),
        );
      const binding = await client.resolveGitRemoteBinding(remoteUrl).orThrow();
      expect(binding.kind).toBe('several');
      expect(binding.kind === 'several' && binding.projectKeys).toHaveLength(501);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(new URL(String(fetchSpy.mock.calls[1][0])).searchParams.get('pageIndex')).toBe('2');
    });

    it('is unknown on SonarQube Server when a later page fails', async () => {
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          okJsonResponse({
            projectBindings: [{ projectId: 'id-1', projectKey: 'key-1' }],
            page: { pageIndex: 1, pageSize: 1, total: 2 },
          }),
        )
        .mockResolvedValueOnce({ ...okJsonResponse({}), ok: false, status: 500 });
      expect(await client.resolveGitRemoteBinding(remoteUrl).orThrow()).toEqual({
        kind: 'unknown',
      });
    });

    it('looks up many SonarCloud bindings in batches that keep each URL short', async () => {
      const ids = Array.from({ length: 120 }, (_, i) => `proj:${i}`);
      const keysOf = (url: string) =>
        (new URL(url).searchParams.get('projectIds') ?? '').split(',').map((id) => `key-${id}`);
      fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(((input: string | URL | Request) => {
        const url = urlOf(input);
        if (url.includes('/dop-translation/project-bindings')) {
          return Promise.resolve(
            okJsonResponse({ bindings: ids.map((projectId) => ({ projectId })) }),
          );
        }
        return Promise.resolve(okJsonResponse({ components: keysOf(url).map((key) => ({ key })) }));
      }) as typeof fetch);

      const binding = await cloudClient.resolveGitRemoteBinding(remoteUrl, 'my-org').orThrow();

      expect(binding.kind === 'several' && binding.projectKeys).toHaveLength(120);
      const searches = (fetchSpy.mock.calls as [string | URL | Request][])
        .map(([input]) => new URL(urlOf(input)))
        .filter((url) => url.pathname.endsWith('/search_projects'));
      expect(
        searches.map((url) => (url.searchParams.get('projectIds') ?? '').split(',').length),
      ).toEqual([50, 50, 20]);
    });

    it('is unknown when one SonarCloud batch answers unusably', async () => {
      const ids = Array.from({ length: 60 }, (_, i) => `proj:${i}`);
      let searches = 0;
      fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(((input: string | URL | Request) => {
        if (urlOf(input).includes('/dop-translation/project-bindings')) {
          return Promise.resolve(
            okJsonResponse({ bindings: ids.map((projectId) => ({ projectId })) }),
          );
        }
        searches++;
        return Promise.resolve(
          okJsonResponse(searches === 1 ? { components: [{ key: 'a' }] } : {}),
        );
      }) as typeof fetch);

      expect(await cloudClient.resolveGitRemoteBinding(remoteUrl, 'my-org').orThrow()).toEqual({
        kind: 'unknown',
      });
    });

    it('ignores a SonarQube Server binding without a project key when others are usable', async () => {
      fetchSpy = mockFetch({
        projectBindings: [
          { projectId: 'proj:1', projectKey: 'project-a' },
          { projectId: 'proj:2' },
        ],
      });
      expect(await client.resolveGitRemoteBinding(remoteUrl).orThrow()).toEqual({
        kind: 'in-org',
        projectKey: 'project-a',
      });
    });

    it('is unknown on SonarQube Server when no binding has a project key', async () => {
      fetchSpy = mockFetch({ projectBindings: [{ projectId: 'proj:1' }, { projectId: 'proj:2' }] });
      expect(await client.resolveGitRemoteBinding(remoteUrl).orThrow()).toEqual({
        kind: 'unknown',
      });
    });

    /** A server answering page after page, each with 500 fresh keys, as far as `total` allows. */
    function mockPagedBindings(total: number) {
      return spyOn(globalThis, 'fetch').mockImplementation(((input: string | URL | Request) => {
        const pageIndex = Number(new URL(urlOf(input)).searchParams.get('pageIndex'));
        const first = (pageIndex - 1) * 500;
        const count = Math.max(0, Math.min(500, total - first));
        return Promise.resolve(
          okJsonResponse({
            projectBindings: Array.from({ length: count }, (_, i) => ({
              projectId: `id-${first + i}`,
              projectKey: `key-${first + i}`,
            })),
            page: { pageIndex, pageSize: 500, total },
          }),
        );
      }) as typeof fetch);
    }

    it('reads every page of a SonarQube Server monorepo with tens of thousands of bindings', async () => {
      fetchSpy = mockPagedBindings(30_000);
      const binding = await client.resolveGitRemoteBinding(remoteUrl).orThrow();
      expect(binding.kind).toBe('several');
      expect(binding.kind === 'several' && binding.projectKeys).toHaveLength(30_000);
      expect(fetchSpy).toHaveBeenCalledTimes(60);
    });

    it('is unknown on SonarQube Server when every page repeats the first one', async () => {
      const page = Array.from({ length: 500 }, (_, i) => ({
        projectId: `id-${i}`,
        projectKey: `key-${i}`,
      }));
      fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
        okJsonResponse({
          projectBindings: page,
          page: { pageIndex: 1, pageSize: 500, total: 1_000_000 },
        }),
      );
      expect(await client.resolveGitRemoteBinding(remoteUrl).orThrow()).toEqual({
        kind: 'unknown',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('is in-org on SonarQube Server when a binding exists', async () => {
      fetchSpy = mockFetch({
        projectBindings: [{ projectId: 'proj:123', projectKey: 'my-project' }],
      });
      expect(await client.resolveGitRemoteBinding(remoteUrl).orThrow()).toEqual({
        kind: 'in-org',
        projectKey: 'my-project',
      });
    });
  });

  describe('listDopSettings', () => {
    it('filters settings by platform', async () => {
      const gitlab = {
        id: 'g1',
        key: 'my-gitlab',
        type: 'gitlab',
        url: 'https://gitlab.com',
      } satisfies DopSetting;
      const github = {
        id: 'gh1',
        key: 'my-github',
        type: 'github',
        url: 'https://api.github.com',
      } satisfies DopSetting;
      fetchSpy = mockFetch({ dopSettings: [gitlab, github] });

      expect(await client.listDopSettings('gitlab').orThrow()).toEqual([gitlab]);
      expect(await client.listDopSettings('github').orThrow()).toEqual([github]);
    });

    it('returns an empty list when nothing is configured', async () => {
      fetchSpy = mockFetch({ dopSettings: [] });
      expect(await client.listDopSettings('github').orThrow()).toEqual([]);
    });
  });

  describe('getAllProjectBindings', () => {
    it('returns project keys grouped by repository for a single page', async () => {
      fetchSpy = mockFetch({
        projectBindings: [{ projectKey: 'my-project', repository: '123' }],
        page: { total: 1, pageSize: 500, pageIndex: 1 },
      });
      const result = await client.getAllProjectBindings('dop-id').orThrow();
      expect(result.get('123')).toEqual(new Set(['my-project']));
      expect(result.size).toBe(1);
    });

    it('paginates using the server-returned pageSize', async () => {
      // Server caps at 2 items per page even though we request 500
      const page1 = {
        projectBindings: [
          { projectKey: 'p1', repository: '1' },
          { projectKey: 'p2', repository: '2' },
        ],
        page: { total: 3, pageSize: 2, pageIndex: 1 },
      };
      const page2 = {
        projectBindings: [{ projectKey: 'p3', repository: '3' }],
        page: { total: 3, pageSize: 2, pageIndex: 2 },
      };
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () => Promise.resolve(page1),
          text: () => Promise.resolve(JSON.stringify(page1)),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () => Promise.resolve(page2),
          text: () => Promise.resolve(JSON.stringify(page2)),
        } as Response);
      const result = await client.getAllProjectBindings('dop-id').orThrow();
      expect(result.size).toBe(3);
      expect(result.get('3')).toEqual(new Set(['p3']));
    });

    it('preserves distinct projects across pages and deduplicates repeated bindings', async () => {
      fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          okJsonResponse({
            projectBindings: [
              { repository: 'Org/Repo', projectKey: 'first' },
              { repository: 'org/other', projectKey: 'other' },
            ],
            page: { total: 4, pageSize: 2, pageIndex: 1 },
          }),
        )
        .mockResolvedValueOnce(
          okJsonResponse({
            projectBindings: [
              { repository: 'org/repo', projectKey: 'second' },
              { repository: 'ORG/REPO', projectKey: 'first' },
            ],
            page: { total: 4, pageSize: 2, pageIndex: 2 },
          }),
        );
      const result = await client.getAllProjectBindings('dop-id').orThrow();
      expect(result).toEqual(
        new Map([
          ['org/repo', new Set(['first', 'second'])],
          ['org/other', new Set(['other'])],
        ]),
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('passes dopSettingId as a query parameter', async () => {
      fetchSpy = mockFetch({
        projectBindings: [],
        page: { total: 0, pageSize: 500, pageIndex: 1 },
      });
      await client.getAllProjectBindings('my-dop-id').orThrow();
      const url = new URL(lastFetchUrl(fetchSpy));
      expect(url.searchParams.get('dopSettingId')).toBe('my-dop-id');
    });
  });
});
