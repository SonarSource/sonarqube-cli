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

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { findGitRoot } from '@/core/host/git/discover.ts';

/** Maven and Gradle module files are left out: such a build is usually one SonarQube project. */
const WORKSPACE_FILES = [
  'pnpm-workspace.yaml',
  'lerna.json',
  'nx.json',
  'turbo.json',
  'rush.json',
  'go.work',
];

/** Whether the repository root declares a workspace, which only ever causes a hint. */
export function hasWorkspaceMarkers(projectRoot: string): boolean {
  const { gitRoot, isGit } = findGitRoot(projectRoot);
  const root = isGit ? gitRoot : projectRoot;
  return (
    WORKSPACE_FILES.some((name) => existsSync(join(root, name))) ||
    hasPackageWorkspaces(root) ||
    hasCargoWorkspace(root)
  );
}

function hasPackageWorkspaces(root: string): boolean {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return (
      manifest !== null && typeof manifest === 'object' && Object.hasOwn(manifest, 'workspaces')
    );
  } catch {
    return false;
  }
}

function hasCargoWorkspace(root: string): boolean {
  try {
    return readFileSync(join(root, 'Cargo.toml'), 'utf8')
      .split('\n')
      .some((line) => line.split('#', 1)[0].trim() === '[workspace]');
  } catch {
    return false;
  }
}
