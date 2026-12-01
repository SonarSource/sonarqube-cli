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

import type { DopRepository } from './import-api.ts';
import { type FetchPage, iterateRepoPages } from './repository-collection.ts';

function matchesRepositorySlug(
  repositorySlug: string,
  requestedSlug: string,
  almKey: string | undefined,
  bitbucketWorkspace: string | undefined,
): boolean {
  if (requestedSlug === repositorySlug) return true;
  if (almKey !== 'bitbucket' || repositorySlug.includes('/')) return false;

  // Cloud returns repository-only slugs, so qualify them with the verified linked workspace.
  const segments = requestedSlug.split('/');
  const [workspace, repository] = segments;
  return (
    segments.length === 2 &&
    workspace !== '' &&
    repository !== '' &&
    workspace === bitbucketWorkspace &&
    repository === repositorySlug
  );
}

/**
 * Fetch an org's repositories page by page, stopping as soon as every requested slug has been
 * matched instead of always scanning the whole org.
 */
export async function findReposBySlugs(
  fetchPage: FetchPage,
  slugs: string[],
  almKey: string | undefined,
  bitbucketWorkspace: string | undefined,
): Promise<Map<string, DopRepository>> {
  const remaining = new Set(slugs);
  const found = new Map<string, DopRepository>();

  for await (const { repositories } of iterateRepoPages(fetchPage)) {
    for (const repo of repositories) {
      const matchingSlugs = [...remaining].filter((slug) =>
        matchesRepositorySlug(repo.slug, slug, almKey, bitbucketWorkspace),
      );
      for (const slug of matchingSlugs) {
        found.set(slug, repo);
        remaining.delete(slug);
      }
    }
    if (remaining.size === 0) break;
  }

  return found;
}
