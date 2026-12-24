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
  TEMPORARY_PROJECT_PREFIX,
} from './staging';

const MIN_AGE_MS = 3 * 60 * 60 * 1000;
const MAX_DELETIONS = 50;
/** Temporary keys did not exist before this date, so an earlier one means the API changed its format. */
const EARLIEST_CREATION_MS = Date.UTC(2026, 11, 1);
const PROTECTED_PROJECT_KEYS = [ANALYZED_PROJECT_KEY];

export interface StagingProject {
  key: string;
  /** Creation time in milliseconds. */
  createdAt?: number;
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
  if (typeof createdAt !== 'number' || !(createdAt >= EARLIEST_CREATION_MS)) {
    throw new Error(`Unexpected creation date of ${key}: ${JSON.stringify(createdAt)}`);
  }
  return createdAt;
}

async function listTemporaryProjects(cfg: StagingConfig): Promise<StagingProject[]> {
  const params = new URLSearchParams({
    organization: cfg.org,
    q: TEMPORARY_PROJECT_PREFIX,
    additionalFields: 'scanContext',
    ps: '500',
  });
  const response = await fetch(`${cfg.serverUrl}/api/projects/search?${params.toString()}`, {
    headers: { Authorization: `Bearer ${cfg.token}` },
  });
  if (!response.ok) {
    throw new Error(`Failed to list projects of ${cfg.org}: HTTP ${response.status}`);
  }
  const { components } = (await response.json()) as { components: StagingProject[] };
  return components;
}

export async function cleanUpStaging(cfg: StagingConfig): Promise<void> {
  for (const org of [cfg.org, cfg.secondOrg]) {
    const orgCfg = { ...cfg, org };
    const leftovers = selectLeftovers(await listTemporaryProjects(orgCfg), Date.now());
    console.log(`${org}: ${leftovers.length} leftover project(s)`);
    for (const projectKey of leftovers) {
      await deleteProject(orgCfg, projectKey);
      console.log(`Deleted ${projectKey}`);
    }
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
