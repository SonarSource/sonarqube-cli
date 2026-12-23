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
const REQUEST_TIMEOUT_MS = 10_000;
const SEARCH_INDEX_POLL_MS = 500;
const SEARCH_MAX_BACKOFF_MS = 5_000;
const SEARCH_CONSECUTIVE_HITS = 5;

export type StagingRegion = 'eu';

export const STAGING_REGIONS: StagingRegion[] = ['eu'];

interface RegionDescriptor {
  tokenEnv: string;
  org: string;
  secondOrg: string;
  serverUrl: string;
  apiUrl: string;
  cloudUrlEnv: string;
  cloudApiUrlEnv: string;
}

const REGIONS: Record<StagingRegion, RegionDescriptor> = {
  eu: {
    tokenEnv: 'SONARQUBE_CLI_E2E_TOKEN',
    org: 'techsq-cli-e2e-tests',
    secondOrg: 'techsq-cli-e2e-tests-second',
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
  /** Another organization of the staging account, for tests that switch between the two. */
  secondOrg: string;
  serverUrl: string;
  apiUrl: string;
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
    secondOrg: descriptor.secondOrg,
    serverUrl: descriptor.serverUrl,
    apiUrl: descriptor.apiUrl,
    hasCredentials: token.length > 0,
    cliEnv: {
      SONARQUBE_CLI_TOKEN: token,
      SONARQUBE_CLI_ORG: descriptor.org,
      SONARQUBE_CLI_SERVER: descriptor.serverUrl,
      [descriptor.cloudUrlEnv]: descriptor.serverUrl,
      [descriptor.cloudApiUrlEnv]: descriptor.apiUrl,
      SONAR_SECRETS_SONARCLOUD_URL: descriptor.serverUrl,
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
  if (!isTemporaryProjectKey(projectKey)) {
    throw new Error(`Build the key of a staging project with temporaryProjectKey: ${projectKey}`);
  }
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

/** Looks the project up by key, which sees new projects right away, unlike the search. */
export async function projectExists(cfg: StagingConfig, projectKey: string): Promise<boolean> {
  const params = new URLSearchParams({ component: projectKey });
  const response = await fetch(`${cfg.serverUrl}/api/components/show?${params.toString()}`, {
    headers: { Authorization: `Bearer ${cfg.token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok && response.status !== 404) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `Failed to look up staging project ${projectKey}: HTTP ${response.status} ${body}`,
    );
  }
  return response.ok;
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

interface SearchAttempt {
  found: boolean;
  failure?: string;
  retryable?: boolean;
  retryAfterMs?: number;
}

function requestSearch(cfg: StagingConfig, query: string, timeoutMs: number): Promise<Response> {
  const params = new URLSearchParams({ organization: cfg.org, q: query, ps: '500' });
  return fetch(`${cfg.serverUrl}/api/components/search?${params.toString()}`, {
    headers: { Authorization: `Bearer ${cfg.token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function includesProject(response: Response, projectKey: string): Promise<boolean> {
  const { components } = (await response.json()) as { components: Array<{ key: string }> };
  return components.some((component) => component.key === projectKey);
}

function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get('Retry-After'));
  return Number.isFinite(seconds) ? seconds * 1000 : 0;
}

async function failedAttempt(response: Response): Promise<SearchAttempt> {
  return {
    found: false,
    failure: `HTTP ${response.status} ${await response.text()}`,
    retryable: response.status === 429 || response.status >= 500,
    retryAfterMs: retryAfterMs(response),
  };
}

async function searchProject(
  cfg: StagingConfig,
  projectKey: string,
  timeoutMs: number,
): Promise<SearchAttempt> {
  try {
    const response = await requestSearch(cfg, projectKey, timeoutMs);
    return response.ok
      ? { found: await includesProject(response, projectKey) }
      : await failedAttempt(response);
  } catch (error) {
    return { found: false, failure: String(error), retryable: true };
  }
}

async function waitForProject(
  cfg: StagingConfig,
  projectKey: string,
  deadline: number,
): Promise<void> {
  let backoffMs = SEARCH_INDEX_POLL_MS;
  let consecutiveHits = 0;
  for (;;) {
    const remainingMs = Math.max(deadline - Date.now(), 1);
    const attempt = await searchProject(cfg, projectKey, Math.min(remainingMs, REQUEST_TIMEOUT_MS));
    consecutiveHits = attempt.found ? consecutiveHits + 1 : 0;
    if (consecutiveHits === SEARCH_CONSECUTIVE_HITS) {
      return;
    }

    backoffMs = attempt.failure
      ? Math.min(backoffMs * 2, SEARCH_MAX_BACKOFF_MS)
      : SEARCH_INDEX_POLL_MS;
    const delayMs = Math.max(backoffMs, attempt.retryAfterMs ?? 0);
    const isPermanent = attempt.failure !== undefined && !attempt.retryable;
    if (isPermanent || Date.now() + delayMs >= deadline) {
      const reason =
        attempt.failure ??
        `found by the last ${consecutiveHits} searches, need ${SEARCH_CONSECUTIVE_HITS} in a row`;
      throw new Error(`Staging project ${projectKey} did not become searchable: ${reason}`);
    }
    await Bun.sleep(delayMs);
  }
}

/**
 * Waits until search finds the new projects: staging indexes them about a second after creation.
 * Until then a search can find a project and the next one miss it, so several hits in a row count.
 * Timeouts, network errors, HTTP 429 and 5xx are retried with backoff within the same time budget.
 */
export async function waitUntilSearchable(
  cfg: StagingConfig,
  projectKeys: string[],
): Promise<void> {
  const deadline = Date.now() + SEARCH_INDEX_TIMEOUT_MS;
  await Promise.all(projectKeys.map((projectKey) => waitForProject(cfg, projectKey, deadline)));
}

const TOKEN_LIFETIME_MS = 2 * 60 * 60 * 1000;

/**
 * Creates a user token for the staging account. Revoke it with {@link revokeUserToken}. It expires
 * on its own if a cancelled run never gets there.
 */
export async function createUserToken(cfg: StagingConfig, name: string): Promise<string> {
  const response = await postForm(cfg, 'api/user_tokens/generate', {
    name,
    expirationDate: new Date(Date.now() + TOKEN_LIFETIME_MS)
      .toISOString()
      .replace(/\.\d+Z$/, '+0000'),
  });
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

/** Checks whether staging still accepts the token. */
export async function isTokenValid(cfg: StagingConfig, token: string): Promise<boolean> {
  const response = await fetch(`${cfg.serverUrl}/api/authentication/validate`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Failed to validate a staging token: HTTP ${response.status} ${body}`);
  }
  const { valid } = (await response.json()) as { valid: boolean };
  return valid;
}

const TOKEN_REVOCATION_TIMEOUT_MS = 10_000;
const TOKEN_REVOCATION_POLL_MS = 500;

/** Waits until staging rejects the token, which can take a moment after it was revoked. */
export async function waitUntilTokenInvalid(cfg: StagingConfig, token: string): Promise<void> {
  const deadline = Date.now() + TOKEN_REVOCATION_TIMEOUT_MS;
  while (await isTokenValid(cfg, token)) {
    if (Date.now() > deadline) {
      throw new Error('Staging still accepts the token');
    }
    await Bun.sleep(TOKEN_REVOCATION_POLL_MS);
  }
}

const TEMPORARY_PROJECT_PREFIX = 'sonarqube-cli-its-tmp-';

const TEMPORARY_PROJECT_KEY = new RegExp(
  `^${TEMPORARY_PROJECT_PREFIX}[a-z]+(-[a-z]+)*-[0-9a-f]{32}$`,
);

/** A random token that also works as a search term matching only the projects it is part of. */
export function randomToken(): string {
  return crypto.randomUUID().replaceAll('-', '');
}

/** Builds the key of a project that staging-cleanup.ts may delete when a run leaves it behind. */
export function temporaryProjectKey(label: string, token = randomToken()): string {
  return `${TEMPORARY_PROJECT_PREFIX}${label}-${token}`;
}

export function isTemporaryProjectKey(projectKey: string): boolean {
  return TEMPORARY_PROJECT_KEY.test(projectKey);
}

// Persistent EU fixture. See analyzed-project.md for recreation instructions.
export const ANALYZED_PROJECT_KEY = 'techsq-cli-e2e-tests_analyzed';
