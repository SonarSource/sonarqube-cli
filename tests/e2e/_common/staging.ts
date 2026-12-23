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

/**
 * Shared helpers for e2e tests that run the real CLI against SonarQube Cloud
 * staging (EU): per-region config plus project create/delete over the Web
 * API.
 */

const SEARCH_INDEX_TIMEOUT_MS = 30_000;
const SEARCH_INDEX_POLL_MS = 500;

export type StagingRegion = 'eu';

export const STAGING_REGIONS: StagingRegion[] = ['eu'];

interface RegionDescriptor {
  tokenEnv: string;
  org: string;
  serverUrl: string;
  apiUrl: string;
  cloudUrlEnv: string;
  cloudApiUrlEnv: string;
}

const REGIONS: Record<StagingRegion, RegionDescriptor> = {
  eu: {
    tokenEnv: 'SONARQUBE_CLI_E2E_TOKEN',
    org: 'techsq-cli-e2e-tests',
    serverUrl: 'https://sc-staging.io',
    apiUrl: 'https://api.sc-staging.io',
    cloudUrlEnv: 'SONARQUBE_CLI_SONARCLOUD_URL',
    cloudApiUrlEnv: 'SONARQUBE_CLI_SONARCLOUD_API_URL',
  },
};

export interface StagingConfig {
  region: StagingRegion;
  token: string;
  org: string;
  serverUrl: string;
  hasCredentials: boolean;
  /**
   * Environment overrides that point the spawned CLI binary at staging. Pass as
   * `extraEnv` to `harness.run(...)`.
   */
  cliEnv: Record<string, string>;
}

/**
 * Resolves staging configuration for a region from the environment. Safe to
 * call at module load time; `hasCredentials` is false (rather than throwing)
 * when the token is missing so suites can `describe.skipIf(!cfg.hasCredentials)`.
 */
export function stagingConfig(region: StagingRegion): StagingConfig {
  const descriptor = REGIONS[region];
  const token = process.env[descriptor.tokenEnv] ?? '';
  return {
    region,
    token,
    org: descriptor.org,
    serverUrl: descriptor.serverUrl,
    hasCredentials: token.length > 0,
    cliEnv: {
      SONARQUBE_CLI_TOKEN: token,
      SONARQUBE_CLI_ORG: descriptor.org,
      SONARQUBE_CLI_SERVER: descriptor.serverUrl,
      [descriptor.cloudUrlEnv]: descriptor.serverUrl,
      [descriptor.cloudApiUrlEnv]: descriptor.apiUrl,
    },
  };
}

async function postForm(
  cfg: StagingConfig,
  path: string,
  params: Record<string, string>,
): Promise<Response> {
  return fetch(`${cfg.serverUrl}/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params).toString(),
  });
}

/**
 * Provisions a project in the staging org via `POST api/projects/create`.
 * Throws on a non-2xx response so a setup failure aborts the test loudly.
 */
export async function createProject(cfg: StagingConfig, projectKey: string): Promise<void> {
  const response = await postForm(cfg, 'api/projects/create', {
    organization: cfg.org,
    project: projectKey,
    name: projectKey,
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `Failed to create staging project ${projectKey}: HTTP ${response.status} ${body}`,
    );
  }
}

/**
 * Deletes a staging project via `POST api/projects/bulk_delete`. Best-effort:
 * intended for `afterEach` teardown, so callers should ignore rejections.
 */
export async function deleteProject(cfg: StagingConfig, projectKey: string): Promise<void> {
  const response = await postForm(cfg, 'api/projects/bulk_delete', {
    organization: cfg.org,
    projects: projectKey,
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `Failed to delete staging project ${projectKey}: HTTP ${response.status} ${body}`,
    );
  }
}

async function isSearchable(cfg: StagingConfig, projectKey: string): Promise<boolean> {
  const query = new URLSearchParams({ organization: cfg.org, q: projectKey, ps: '500' });
  const response = await fetch(`${cfg.serverUrl}/api/components/search?${query.toString()}`, {
    headers: { Authorization: `Bearer ${cfg.token}` },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Failed to search staging projects: HTTP ${response.status} ${body}`);
  }
  const { components } = (await response.json()) as { components: Array<{ key: string }> };
  return components.some((component) => component.key === projectKey);
}

/** Waits until search finds the new projects: staging indexes them about a second after creation. */
export async function waitUntilSearchable(
  cfg: StagingConfig,
  projectKeys: string[],
): Promise<void> {
  const deadline = Date.now() + SEARCH_INDEX_TIMEOUT_MS;
  for (const projectKey of projectKeys) {
    while (!(await isSearchable(cfg, projectKey))) {
      if (Date.now() > deadline) {
        throw new Error(`Staging project ${projectKey} did not become searchable`);
      }
      await Bun.sleep(SEARCH_INDEX_POLL_MS);
    }
  }
}

/** Creates a user token for the staging account. Revoke it with {@link revokeUserToken}. */
export async function createUserToken(cfg: StagingConfig, name: string): Promise<string> {
  const response = await postForm(cfg, 'api/user_tokens/generate', { name });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Failed to create staging token ${name}: HTTP ${response.status} ${body}`);
  }
  const { token } = (await response.json()) as { token: string };
  return token;
}

/** Revokes a staging token by name. Succeeds when the token is already revoked. */
export async function revokeUserToken(cfg: StagingConfig, name: string): Promise<void> {
  const response = await postForm(cfg, 'api/user_tokens/revoke', { name });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Failed to revoke staging token ${name}: HTTP ${response.status} ${body}`);
  }
}

/** Builds a unique project key for a test run. */
export function uniqueProjectKey(prefix: string): string {
  const random = Math.floor(Math.random() * 0x7fffffff);
  return `${prefix}-${random}`;
}
