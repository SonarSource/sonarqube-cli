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

// SonarQube project-bindings API wrapper: mapping DevOps platform repositories to projects.

import logger from '../observability/logger.ts';
import { okAsync, type ResultAsync } from '../result.ts';
import type { HttpClientError } from './errors.ts';
import { stripGitRemoteUrlUserinfo } from './git-remote-url.ts';
import type { SonarHttpClient } from './http-client.ts';
import { hasNextPage, type Paging } from './paging.ts';
import { MAX_PAGE_SIZE, PROJECT_IDS_PER_REQUEST } from './projects.ts';

const DOP_PLATFORMS = ['github', 'gitlab', 'azure', 'bitbucket', 'bitbucketcloud'] as const;

export type DopPlatform = (typeof DOP_PLATFORMS)[number];

export interface DopSetting {
  id: string;
  key: string;
  type: DopPlatform;
  url?: string;
}

/** `unknown` covers every lookup that failed or answered unusably, so callers never read it as `unbound`. */
export type GitRemoteBinding =
  | { kind: 'unbound' }
  | { kind: 'in-org'; projectKey: string }
  /** A monorepo: the remote is bound to several projects of the organization, one per folder. */
  | { kind: 'several'; projectKeys: string[] }
  | { kind: 'other-org' }
  | { kind: 'unknown' };

const UNBOUND: GitRemoteBinding = { kind: 'unbound' };
const OTHER_ORG: GitRemoteBinding = { kind: 'other-org' };
const UNKNOWN: GitRemoteBinding = { kind: 'unknown' };

export class ProjectBindingsClient {
  private readonly client: SonarHttpClient;

  constructor(client: SonarHttpClient) {
    this.client = client;
  }

  /**
   * Resolve a project key from a git repository remote URL using server-side bindings.
   * Null means a successful empty binding lookup; undefined means skipped, failed, or several projects.
   * SonarQube Server: GET /api/v2/dop-translation/project-bindings
   * SonarQube Cloud: GET /dop-translation/project-bindings, then search_projects by project id.
   */
  getProjectKeyByGitRemote(
    remoteUrl: string,
    orgKey?: string,
  ): ResultAsync<string | null | undefined, HttpClientError> {
    return this.resolveGitRemoteBinding(remoteUrl, orgKey).map((binding) => {
      switch (binding.kind) {
        case 'unbound':
          return null;
        case 'in-org':
          return binding.projectKey;
        case 'several':
          logger.debug(
            `Multiple project bindings (${binding.projectKeys.length}) for the git remote; skipping ambiguous git remote auto-discovery`,
          );
          return undefined;
        case 'other-org':
        case 'unknown':
          return undefined;
      }
    });
  }

  /**
   * Classifies what the server binds the git remote to, in one pass over the lookups.
   * `other-org` is SonarQube Cloud only: the remote is bound to a project the organization lacks.
   */
  resolveGitRemoteBinding(
    remoteUrl: string,
    orgKey?: string,
  ): ResultAsync<GitRemoteBinding, HttpClientError> {
    const sanitizedRemoteUrl = stripGitRemoteUrlUserinfo(remoteUrl);
    if (!this.client.isCloud) {
      return this.getSqsProjectKeysByRemoteUrl(sanitizedRemoteUrl).map((keys): GitRemoteBinding =>
        keys === null ? UNBOUND : classifyBoundKeys(keys, UNKNOWN),
      );
    }
    if (!orgKey) {
      return okAsync(UNKNOWN);
    }
    return this.getSqcProjectIdsByRemoteUrl(sanitizedRemoteUrl).andThen((projectIds) => {
      if (!projectIds) {
        return okAsync<GitRemoteBinding, HttpClientError>(projectIds === null ? UNBOUND : UNKNOWN);
      }
      return this.searchSonarCloudProjectKeysByIds(projectIds, orgKey).map((keys) =>
        classifyBoundKeys(keys && uniqueValues(keys), OTHER_ORG),
      );
    });
  }

  /**
   * Bound project keys over every page; null when the remote is bound to none, undefined when any
   * page was unusable. A monorepo can bind more projects than one page holds.
   */
  private getSqsProjectKeysByRemoteUrl(
    remoteUrl: string,
  ): ResultAsync<string[] | null | undefined, HttpClientError> {
    const fetchPage = (
      pageIndex: number,
      found: Array<string | undefined>,
    ): ResultAsync<Array<string | undefined> | undefined, HttpClientError> =>
      this.client
        .getSafe<{
          projectBindings: Array<{ projectId: string; projectKey: string }>;
          page?: Paging;
        }>('/api/v2/dop-translation/project-bindings', {
          repositoryUrl: remoteUrl,
          pageIndex,
          pageSize: MAX_PAGE_SIZE,
        })
        .andThen((result) => {
          const bindings = result.response.ok ? result.value?.projectBindings : undefined;
          if (!Array.isArray(bindings)) {
            return okAsync(undefined);
          }
          const pageKeys = bindings.map((b) => b.projectKey);
          const seen = new Set(found);
          // A server that ignores pageIndex repeats one page: a list that stopped growing is not complete.
          if (pageIndex > 1 && pageKeys.length > 0 && pageKeys.every((key) => seen.has(key))) {
            return okAsync(undefined);
          }
          const keys = [...found, ...pageKeys];
          const page = result.value?.page;
          // An answer without paging is a single page.
          const last =
            !page ||
            bindings.length === 0 ||
            !hasNextPage({ ...page, pageIndex, pageSize: page.pageSize || MAX_PAGE_SIZE });
          return last ? okAsync(keys) : fetchPage(pageIndex + 1, keys);
        });
    return fetchPage(1, []).map((keys) => {
      if (keys === undefined) {
        return undefined;
      }
      return keys.length === 0 ? null : uniqueValues(keys);
    });
  }

  /** Bound project ids; null when the remote is bound to none, undefined when the answer was unusable. */
  private getSqcProjectIdsByRemoteUrl(
    remoteUrl: string,
  ): ResultAsync<string[] | null | undefined, HttpClientError> {
    const endpoint = `/dop-translation/project-bindings?url=${encodeURIComponent(remoteUrl)}`;
    return this.client
      .getSafe<{ bindings: Array<{ projectId: string }> }>(endpoint)
      .map((result) => {
        const bindings = result.response.ok ? result.value?.bindings : undefined;
        if (!Array.isArray(bindings)) {
          return undefined;
        }
        return bindings.length === 0 ? null : uniqueValues(bindings.map((b) => b.projectId));
      });
  }

  /**
   * Keys of the organization's projects with these ids; undefined when any response was unusable.
   * The ids go in batches, which keeps each URL short and each answer on one page.
   */
  private searchSonarCloudProjectKeysByIds(
    projectIds: string[],
    orgKey: string,
  ): ResultAsync<string[] | undefined, HttpClientError> {
    let keys: ResultAsync<string[] | undefined, HttpClientError> = okAsync([]);
    for (let start = 0; start < projectIds.length; start += PROJECT_IDS_PER_REQUEST) {
      const batch = projectIds.slice(start, start + PROJECT_IDS_PER_REQUEST);
      // Chained rather than parallel: a few small requests at most, and one failure ends them.
      keys = keys.andThen((found) =>
        found === undefined
          ? okAsync(undefined)
          : this.searchSonarCloudProjectKeyBatch(batch, orgKey).map(
              (batchKeys) => batchKeys && [...found, ...batchKeys],
            ),
      );
    }
    return keys;
  }

  private searchSonarCloudProjectKeyBatch(
    projectIds: string[],
    orgKey: string,
  ): ResultAsync<string[] | undefined, HttpClientError> {
    return this.client
      .getSafe<{ components: Array<{ key: string }> }>('/api/components/search_projects', {
        projectIds: projectIds.join(','),
        organization: orgKey,
        ps: PROJECT_IDS_PER_REQUEST,
      })
      .map((result) => {
        if (!result.response.ok) {
          return undefined;
        }
        const components = result.value?.components;
        return Array.isArray(components) ? components.map((component) => component.key) : undefined;
      });
  }

  // ---------------------------------------------------------------------------
  // Admin / CI setup — SonarQube Server only (SQS v2 endpoints)
  // ---------------------------------------------------------------------------

  listDopSettings(platform?: DopPlatform): ResultAsync<DopSetting[], HttpClientError> {
    return this.client
      .get<DopSettingsResponse>('/api/v2/dop-translation/dop-settings')
      .map((result) =>
        result.dopSettings.flatMap(({ id, key, type, url }) =>
          isDopPlatform(type) && (!platform || type === platform)
            ? [{ id, key, type, ...(url ? { url } : {}) }]
            : [],
        ),
      );
  }

  // filters by dopSettingId to avoid cross-ALM collisions (GitHub, Azure also populate `repository`)
  getAllProjectBindings(
    dopSettingId: string,
  ): ResultAsync<Map<string, Set<string>>, HttpClientError> {
    const pageSize = 500;

    const fetchPage = (
      pageIndex: number,
      bindingMap: Map<string, Set<string>>,
    ): ResultAsync<Map<string, Set<string>>, HttpClientError> =>
      this.client
        .get<ProjectBindingsPageResponse>('/api/v2/dop-translation/project-bindings', {
          pageSize,
          pageIndex,
          dopSettingId,
        })
        .andThen((result) => {
          mergeBindingsPage(result, bindingMap);
          return isLastPage(result, pageIndex, pageSize)
            ? okAsync(bindingMap)
            : fetchPage(pageIndex + 1, bindingMap);
        });

    return fetchPage(1, new Map<string, Set<string>>());
  }
}

interface DopSettingsResponse {
  dopSettings: Array<{ id: string; key: string; type: string; url?: string | null }>;
}

interface ProjectBindingsPageResponse {
  projectBindings: Array<{ projectKey: string; repository: string }>;
  page: Paging;
}

function mergeBindingsPage(
  result: ProjectBindingsPageResponse,
  bindingMap: Map<string, Set<string>>,
): void {
  // SQS preserves repository casing; normalize keys for case-insensitive lookups.
  for (const binding of result.projectBindings) {
    const repository = binding.repository.toLowerCase();
    const projectKeys = bindingMap.get(repository) ?? new Set<string>();
    projectKeys.add(binding.projectKey);
    bindingMap.set(repository, projectKeys);
  }
}

function isDopPlatform(type: string): type is DopPlatform {
  return (DOP_PLATFORMS as readonly string[]).includes(type);
}

function isLastPage(
  result: ProjectBindingsPageResponse,
  pageIndex: number,
  pageSize: number,
): boolean {
  const effectivePageSize = result.page.pageSize || pageSize;
  return (
    result.projectBindings.length === 0 ||
    !hasNextPage({ pageIndex, pageSize: effectivePageSize, total: result.page.total })
  );
}

/** `none` is what an empty list means: a Cloud binding whose projects all live in another organization. */
function classifyBoundKeys(keys: string[] | undefined, none: GitRemoteBinding): GitRemoteBinding {
  if (keys === undefined) {
    return UNKNOWN;
  }
  if (keys.length === 0) {
    return none;
  }
  return keys.length === 1
    ? { kind: 'in-org', projectKey: keys[0] }
    : { kind: 'several', projectKeys: keys };
}

/**
 * The values without duplicates, in the server's order. Missing values are dropped; undefined when
 * none of them is usable, as a malformed answer, so it never reads as an empty binding.
 */
function uniqueValues(values: Array<string | undefined>): string[] | undefined {
  const present = values.filter((value): value is string => Boolean(value));
  if (present.length !== values.length) {
    logger.debug(`Ignored ${values.length - present.length} binding entries without a value`);
  }
  return values.length > 0 && present.length === 0 ? undefined : [...new Set(present)];
}
