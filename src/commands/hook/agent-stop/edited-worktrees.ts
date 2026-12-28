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

import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';

import {
  filterEditedFiles,
  resolveSqaaBranchAtRepoRoot,
} from '@/commands/analyze/sqaa-changeset.ts';
import { runWithConcurrencyLimit } from '@/core/concurrency/concurrency-pool.ts';
import { tryRunGit } from '@/core/host/git/exec.ts';
import { listWorktreeRoots, resolveGitRepoRoot } from '@/core/host/git/worktree.ts';
import { canonicalizePath, isAncestorOrSelf, pathComparisonKey } from '@/core/io/fs-utils.ts';

const GIT_DISCOVERY_CONCURRENCY = 8;

export interface EditedWorktree {
  cwd: string;
  editedFiles: string[];
  branch?: string;
}

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : Number(a > b));

async function resolveAllowedWorktrees(workspaceRoots: string[]) {
  const listings = await Promise.all(workspaceRoots.map((root) => listWorktreeRoots(root)));
  const byKey = new Map<string, string>();
  for (const list of listings) {
    for (const root of list ?? []) byKey.set(pathComparisonKey(root), root);
  }
  return { roots: [...byKey.values()], keys: new Set(byKey.keys()) };
}

async function groupPathsByWorktree(
  paths: string[],
  allowed: { roots: string[]; keys: Set<string> },
): Promise<Map<string, Set<string>>> {
  const files = new Map<string, string>();
  for (const path of paths) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const file = canonicalizePath(path);
    if (allowed.roots.some((root) => isAncestorOrSelf(root, file))) {
      files.set(pathComparisonKey(file), file);
    }
  }
  if (!files.size) return new Map();

  const dirs = [...new Set([...files.values()].map((file) => dirname(file)))];
  const resolved = await runWithConcurrencyLimit(dirs, GIT_DISCOVERY_CONCURRENCY, (dir) =>
    resolveGitRepoRoot(dir),
  );
  const rootByDir = new Map<string, string | null>();
  for (const entry of resolved) {
    if (entry.status === 'rejected') throw entry.reason;
    rootByDir.set(entry.item, entry.value ?? null);
  }

  const groups = new Map<string, Set<string>>();
  for (const file of files.values()) {
    const cwd = rootByDir.get(dirname(file));
    if (!cwd || !allowed.keys.has(pathComparisonKey(cwd)) || !isAncestorOrSelf(cwd, file)) continue;
    const group = groups.get(cwd) ?? new Set<string>();
    group.add(file);
    groups.set(cwd, group);
  }
  return groups;
}

export async function resolveEditedWorktrees(
  workspaceRoots: string[],
  paths: string[],
): Promise<EditedWorktree[]> {
  if (!paths.length || !workspaceRoots.length) return [];
  const allowed = await resolveAllowedWorktrees(workspaceRoots);
  if (!allowed.roots.length) return [];
  const groups = await groupPathsByWorktree(paths, allowed);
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
