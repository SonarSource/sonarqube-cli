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
 * Deletes the temporary projects that cancelled e2e runs left on staging. CI runs this file before
 * the e2e tests. Tokens are never touched: they expire on their own.
 */

import {
  ANALYZED_PROJECT_KEY,
  deleteProject,
  isTemporaryProjectKey,
  STAGING_REGIONS,
  type StagingConfig,
  stagingConfig,
} from './staging';

const MIN_AGE_MS = 3 * 60 * 60 * 1000;
const MAX_DELETIONS = 50;
const MAX_PAGE_SIZE = 5000;
/** Temporary keys did not exist before this date, so an earlier one means the API changed its format. */
const EARLIEST_CREATION_MS = Date.UTC(2026, 11, 1);
const PROTECTED_PROJECT_KEYS = [ANALYZED_PROJECT_KEY];

export interface StagingProject {
  key: string;
  createdAt: string;
}

/** Picks the projects that are safe to delete. Throws when the result looks wrong. */
export function selectLeftovers(
  projects: StagingProject[],
  now: number,
  protectedKeys = PROTECTED_PROJECT_KEYS,
): string[] {
  const temporary = projects.filter((project) => isTemporaryProjectKey(project.key));
  const protectedMatch = temporary.find((project) => protectedKeys.includes(project.key));
  if (protectedMatch) {
    throw new Error(`Protected project ${protectedMatch.key} matches the temporary pattern`);
  }
  const leftovers = temporary.filter((project) => now - creationTime(project) > MIN_AGE_MS);
  if (leftovers.length > MAX_DELETIONS) {
    throw new Error(
      `Refusing to delete ${leftovers.length} projects, the limit is ${MAX_DELETIONS}`,
    );
  }
  return leftovers.map((project) => project.key);
}

function creationTime({ key, createdAt }: StagingProject): number {
  const time = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  if (!(time >= EARLIEST_CREATION_MS)) {
    throw new Error(`Unexpected creation date of ${key}: ${JSON.stringify(createdAt)}`);
  }
  return time;
}

async function getFromApi<T>(
  cfg: StagingConfig,
  path: string,
  params: Record<string, string>,
): Promise<T> {
  const query = new URLSearchParams(params).toString();
  const response = await fetch(`${cfg.apiUrl}/${path}?${query}`, {
    headers: { Authorization: `Bearer ${cfg.token}` },
  });
  if (!response.ok) {
    throw new Error(`GET ${path} for ${cfg.org} failed: HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

async function findOrganizationId(cfg: StagingConfig): Promise<string> {
  const organizations = await getFromApi<{ key: string; uuidV4: string }[]>(
    cfg,
    'organizations/organizations',
    { organizationKey: cfg.org, excludeEligibility: 'true' },
  );
  const organization = organizations.find(({ key }) => key === cfg.org);
  if (!organization?.uuidV4) {
    throw new Error(`Organization ${cfg.org} not found`);
  }
  return organization.uuidV4;
}

async function listProjects(cfg: StagingConfig): Promise<StagingProject[]> {
  const organizationId = await findOrganizationId(cfg);
  const { projects, page } = await getFromApi<{
    projects: (StagingProject & { organizationId: string })[];
    page: { total: number };
  }>(cfg, 'projects/projects', {
    organizationIds: organizationId,
    pageSize: String(MAX_PAGE_SIZE),
  });
  if (projects.length !== page.total) {
    throw new Error(`Listed only ${projects.length} of ${page.total} projects of ${cfg.org}`);
  }
  const foreign = projects.find((project) => project.organizationId !== organizationId);
  if (foreign) {
    throw new Error(`Project ${foreign.key} does not belong to ${cfg.org}`);
  }
  return projects;
}

async function cleanUpOrganization(cfg: StagingConfig): Promise<void> {
  const leftovers = selectLeftovers(await listProjects(cfg), Date.now());
  console.log(`${cfg.org}: ${leftovers.length} leftover project(s)`);
  for (const projectKey of leftovers) {
    await deleteProject(cfg, projectKey);
    console.log(`Deleted ${projectKey}`);
  }
}

export async function cleanUpStaging(cfg: StagingConfig): Promise<void> {
  const errors: unknown[] = [];
  for (const org of [cfg.org, cfg.secondOrg]) {
    try {
      await cleanUpOrganization({ ...cfg, org });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, `Cleanup failed: ${errors.map(String).join('; ')}`);
  }
}

if (import.meta.main) {
  for (const region of STAGING_REGIONS) {
    const cfg = stagingConfig(region);
    if (cfg.hasCredentials) {
      await cleanUpStaging(cfg);
    } else {
      console.log(`No staging token for ${region}, skipping the cleanup`);
    }
  }
}
