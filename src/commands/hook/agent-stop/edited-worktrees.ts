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

import { dirname } from 'node:path';

import { filterEditedFiles } from '@/commands/analyze/sqaa-changeset.ts';
import type { EditedWorktree } from '@/commands/analyze/sqaa-types.ts';
import { mapWithConcurrencyLimit } from '@/core/concurrency/concurrency-pool.ts';
import { resolveGitBranchAtRepoRoot } from '@/core/host/git/branch.ts';
import { tryRunGit } from '@/core/host/git/exec.ts';
import {
  clearGitStdoutCache,
  listWorktreeRoots,
  resolveGitCommonDir,
  resolveGitWorktreeIdentity,
} from '@/core/host/git/worktree.ts';
import {
  canonicalizePath,
  collectRegularFilesUnderRoots,
  isAncestorOrSelf,
  pathComparisonKey,
} from '@/core/io/fs-utils.ts';
import { compareCodeUnits } from '@/core/io/strings.ts';

const GIT_DISCOVERY_CONCURRENCY = 8;

type AllowedWorktrees = Map<string, { root: string; commonDirs: Set<string> }>;

async function resolveAllowedWorktrees(workspaceRoots: string[]): Promise<AllowedWorktrees> {
  const listings = await mapWithConcurrencyLimit(
    [...new Set(workspaceRoots)],
    GIT_DISCOVERY_CONCURRENCY,
    async (root) => {
      const worktrees = await listWorktreeRoots(root);
      if (!worktrees) return null;
      const commonDir = await resolveGitCommonDir(root);
      return commonDir ? { worktrees, commonDirKey: pathComparisonKey(commonDir) } : null;
    },
  );
  const allowed: AllowedWorktrees = new Map();
  for (const listing of listings) {
    if (!listing) continue;
    for (const root of listing.worktrees) {
      const key = pathComparisonKey(root);
      const entry = allowed.get(key) ?? { root, commonDirs: new Set<string>() };
      entry.commonDirs.add(listing.commonDirKey);
      allowed.set(key, entry);
    }
  }
  return allowed;
}

async function groupPathsByWorktree(
  paths: readonly string[],
  allowed: AllowedWorktrees,
): Promise<Map<string, string[]>> {
  const roots = Array.from(allowed.values(), ({ root }) => root);
  const files = collectRegularFilesUnderRoots(paths, roots);
  const dirs = [...new Set(Array.from(files.values(), dirname))];
  const identities = await mapWithConcurrencyLimit(
    dirs,
    GIT_DISCOVERY_CONCURRENCY,
    resolveGitWorktreeIdentity,
  );
  const cwdByDir = new Map<string, string>();
  for (const [index, identity] of identities.entries()) {
    if (!identity) continue;
    const entry = allowed.get(pathComparisonKey(identity.repoRoot));
    if (entry?.commonDirs.has(pathComparisonKey(identity.commonDir))) {
      cwdByDir.set(dirs[index], identity.repoRoot);
    }
  }

  const groups = new Map<string, string[]>();
  for (const file of files.values()) {
    const cwd = cwdByDir.get(dirname(file));
    if (!cwd || !isAncestorOrSelf(cwd, file)) continue;
    const group = groups.get(cwd) ?? [];
    group.push(file);
    groups.set(cwd, group);
  }
  return groups;
}

/** Revalidate uncached Git ownership, branch, and per-file eligibility right before submitting a worktree. */
export async function isEditedWorktreeStillValid(
  workspaceRoots: string[],
  worktree: EditedWorktree,
): Promise<boolean> {
  if (!worktree.editedFiles.length || canonicalizePath(worktree.cwd) !== worktree.cwd) {
    return false;
  }
  const fresh = await resolveEditedWorktrees(workspaceRoots, worktree.editedFiles);
  if (fresh.length !== 1) return false;
  const [current] = fresh;
  const expectedFiles = [...new Set(worktree.editedFiles)].sort(compareCodeUnits);
  return (
    current.cwd === worktree.cwd &&
    current.branch === worktree.branch &&
    current.editedFiles.length === expectedFiles.length &&
    current.editedFiles.every((file, index) => file === expectedFiles[index])
  );
}

export async function resolveEditedWorktrees(
  workspaceRoots: string[],
  paths: readonly string[],
): Promise<EditedWorktree[]> {
  if (!paths.length || !workspaceRoots.length) return [];
  clearGitStdoutCache();
  const allowed = await resolveAllowedWorktrees(workspaceRoots);
  if (!allowed.size) return [];
  const groups = await groupPathsByWorktree(paths, allowed);
  const targets = await mapWithConcurrencyLimit(
    [...groups],
    GIT_DISCOVERY_CONCURRENCY,
    async ([cwd, files]): Promise<EditedWorktree | null> => {
      if (!(await tryRunGit(['rev-parse', '--verify', 'HEAD'], cwd))) return null;
      const editedFiles = await filterEditedFiles(cwd, files.sort(compareCodeUnits));
      if (!editedFiles.length) return null;
      return { cwd, editedFiles, branch: await resolveGitBranchAtRepoRoot(cwd) };
    },
  );
  return targets.filter((target) => target !== null).sort((a, b) => compareCodeUnits(a.cwd, b.cwd));
}
