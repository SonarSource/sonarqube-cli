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

import {
  filterEditedFiles,
  resolveSqaaBranchAtRepoRoot,
} from '@/commands/analyze/sqaa-changeset.ts';
import { runWithConcurrencyLimit } from '@/core/concurrency/concurrency-pool.ts';
import { tryRunGit } from '@/core/host/git/exec.ts';
import {
  type GitWorktreeQueryOptions,
  listWorktreeRoots,
  resolveGitCommonDir,
  resolveGitRepoRoot,
} from '@/core/host/git/worktree.ts';
import {
  canonicalizePath,
  isAncestorOrSelf,
  isRegularFile,
  pathComparisonKey,
} from '@/core/io/fs-utils.ts';

const GIT_DISCOVERY_CONCURRENCY = 8;

export interface EditedWorktree {
  cwd: string;
  editedFiles: string[];
  branch?: string;
}

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : Number(a > b));

interface AllowedWorktrees {
  roots: string[];
  commonDirsByKey: Map<string, Set<string>>;
}

async function resolveAllowedWorktrees(
  workspaceRoots: string[],
  options?: GitWorktreeQueryOptions,
): Promise<AllowedWorktrees> {
  const listings = await Promise.all(
    workspaceRoots.map(async (root) => {
      const [worktrees, commonDir] = await Promise.all([
        listWorktreeRoots(root, options),
        resolveGitCommonDir(root, options),
      ]);
      return worktrees && commonDir
        ? { worktrees, commonDirKey: pathComparisonKey(commonDir) }
        : null;
    }),
  );
  const rootsByKey = new Map<string, string>();
  const commonDirsByKey = new Map<string, Set<string>>();
  for (const entry of listings) {
    if (!entry) continue;
    for (const root of entry.worktrees) {
      const key = pathComparisonKey(root);
      rootsByKey.set(key, root);
      const allowed = commonDirsByKey.get(key) ?? new Set<string>();
      allowed.add(entry.commonDirKey);
      commonDirsByKey.set(key, allowed);
    }
  }
  return { roots: [...rootsByKey.values()], commonDirsByKey };
}

function collectCandidateFiles(paths: string[], allowedRoots: string[]): Map<string, string> {
  const files = new Map<string, string>();
  for (const path of paths) {
    if (!isRegularFile(path)) continue;
    const file = canonicalizePath(path);
    if (allowedRoots.some((root) => isAncestorOrSelf(root, file))) {
      files.set(pathComparisonKey(file), file);
    }
  }
  return files;
}

async function resolveRepoRootsByDir(
  files: Iterable<string>,
  options?: GitWorktreeQueryOptions,
): Promise<Map<string, string | null>> {
  const dirs = [...new Set([...files].map((file) => dirname(file)))];
  const resolved = await runWithConcurrencyLimit(dirs, GIT_DISCOVERY_CONCURRENCY, (dir) =>
    resolveGitRepoRoot(dir, options),
  );
  const rootByDir = new Map<string, string | null>();
  for (const entry of resolved) {
    if (entry.status === 'rejected') throw entry.reason;
    rootByDir.set(entry.item, entry.value ?? null);
  }
  return rootByDir;
}

async function verifyAllowedWorktreeCwds(
  rootByDir: Map<string, string | null>,
  commonDirsByKey: Map<string, Set<string>>,
  options?: GitWorktreeQueryOptions,
): Promise<Set<string>> {
  // Verify common-dir identity so an unpruned worktree path replaced by an unrelated repo is rejected.
  const candidateCwds = [
    ...new Set(
      [...rootByDir.values()].filter(
        (cwd): cwd is string => cwd !== null && commonDirsByKey.has(pathComparisonKey(cwd)),
      ),
    ),
  ];
  const commonDirs = await runWithConcurrencyLimit(
    candidateCwds,
    GIT_DISCOVERY_CONCURRENCY,
    (cwd) => resolveGitCommonDir(cwd, options),
  );
  const verifiedCwds = new Set<string>();
  for (const entry of commonDirs) {
    if (entry.status === 'rejected') throw entry.reason;
    if (!entry.value) continue;
    const expected = commonDirsByKey.get(pathComparisonKey(entry.item));
    if (expected?.has(pathComparisonKey(entry.value))) {
      verifiedCwds.add(entry.item);
    }
  }
  return verifiedCwds;
}

async function groupPathsByWorktree(
  paths: string[],
  allowed: AllowedWorktrees,
  options?: GitWorktreeQueryOptions,
): Promise<Map<string, Set<string>>> {
  const files = collectCandidateFiles(paths, allowed.roots);
  if (!files.size) return new Map();

  const rootByDir = await resolveRepoRootsByDir(files.values(), options);
  const verifiedCwds = await verifyAllowedWorktreeCwds(rootByDir, allowed.commonDirsByKey, options);

  const groups = new Map<string, Set<string>>();
  for (const file of files.values()) {
    const cwd = rootByDir.get(dirname(file));
    if (!cwd || !verifiedCwds.has(cwd) || !isAncestorOrSelf(cwd, file)) continue;
    const group = groups.get(cwd) ?? new Set<string>();
    group.add(file);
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
  const fresh = await resolveEditedWorktrees(workspaceRoots, worktree.editedFiles, { fresh: true });
  if (fresh.length !== 1) return false;
  const [current] = fresh;
  const expectedFiles = [...worktree.editedFiles].sort(byCodeUnit);
  return (
    current.cwd === worktree.cwd &&
    current.branch === worktree.branch &&
    current.editedFiles.length === expectedFiles.length &&
    current.editedFiles.every((file, index) => file === expectedFiles[index])
  );
}

export async function resolveEditedWorktrees(
  workspaceRoots: string[],
  paths: string[],
  options?: GitWorktreeQueryOptions,
): Promise<EditedWorktree[]> {
  if (!paths.length || !workspaceRoots.length) return [];
  const allowed = await resolveAllowedWorktrees(workspaceRoots, options);
  if (!allowed.roots.length) return [];
  const groups = await groupPathsByWorktree(paths, allowed, options);
  if (!groups.size) return [];

  const targets = await Promise.all(
    [...groups].map(async ([cwd, files]): Promise<EditedWorktree | null> => {
      if (!(await tryRunGit(['rev-parse', '--verify', 'HEAD'], cwd))) return null;
      const [editedFiles, branch] = await Promise.all([
        filterEditedFiles(cwd, [...files].sort(byCodeUnit)),
        resolveSqaaBranchAtRepoRoot(undefined, cwd),
      ]);
      return editedFiles.length ? { cwd, editedFiles, branch } : null;
    }),
  );
  return targets
    .filter((target): target is EditedWorktree => target !== null)
    .sort((a, b) => byCodeUnit(a.cwd, b.cwd));
}
