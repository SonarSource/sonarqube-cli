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

import { statSync } from 'node:fs';
import { resolve } from 'node:path';

import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { InvalidOptionError } from '@/core/commands/command-error.ts';
import { SHARED_PROJECT_CONFIG_FILE_NAME } from '@/core/config-constants.ts';
import { findGitRoot } from '@/core/host/git/discover.ts';
import { canonicalizePath, pathComparisonKey, toRelativePosixPath } from '@/core/io/fs-utils.ts';
import { isValidProjectKey } from '@/core/project-key.ts';
import type { Console } from '@/core/ui/console.ts';

export const MISSING_PROJECT_HINT =
  'Check the key, or name the folder without a key to create a project.';

const MAX_NAME_LENGTH = 255;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export function validateProjectKey(key: string, label = '--project'): string {
  const trimmed = key.trim();
  if (!isValidProjectKey(trimmed)) {
    throw new InvalidOptionError(
      `${label} must contain only letters, digits, "-", "_", "." and ":", with at least one non-digit.`,
    );
  }
  return trimmed;
}

export function validateProjectName(name: string, label = '--name'): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > MAX_NAME_LENGTH || CONTROL_CHARACTERS.test(trimmed)) {
    throw new InvalidOptionError(
      `${label} must be non-empty, at most ${MAX_NAME_LENGTH} characters, and free of control characters.`,
    );
  }
  return trimmed;
}

/**
 * The onboarding path the caller consented to up front. It answers the matching prompts. Without
 * it, a non-interactive run links the project found for the directory, or else binds a new one.
 */
export type InitIntent =
  /** Link an existing project: the one found for the directory, or `projectKey`. */
  | { kind: 'link'; projectKey?: string }
  /** Create a project bound to the repository. */
  | { kind: 'bind' };

export function validateIntentOptions(rawOptions: {
  link?: string | boolean;
  bind?: boolean;
  monorepo?: boolean;
}): InitIntent | undefined {
  if (rawOptions.link !== undefined && rawOptions.bind) {
    throw new InvalidOptionError(
      '--link, --bind cannot be combined: each picks a different onboarding path.',
    );
  }
  if (typeof rawOptions.link === 'string' && /[\\/]/.test(rawOptions.link)) {
    throw new InvalidOptionError(
      `--link takes a project key, not a folder (got '${rawOptions.link}').`,
      'Put the folder first: sonar init <folder> --link.',
    );
  }
  if (rawOptions.monorepo && typeof rawOptions.link === 'string') {
    assertMonorepoLinkKey();
  }
  if (rawOptions.bind) {
    return { kind: 'bind' };
  }
  if (rawOptions.link === undefined) {
    return undefined;
  }
  return typeof rawOptions.link === 'string'
    ? { kind: 'link', projectKey: validateProjectKey(rawOptions.link, '--link') }
    : { kind: 'link' };
}

/** A monorepo run maps many roots, so one project key cannot serve them. */
function assertMonorepoLinkKey(): never {
  throw new InvalidOptionError(
    '--link <key> does not apply with several folders: one key cannot serve several roots.',
    'Use a bare --link, and name each folder with sonar init <folder>=<project key>.',
  );
}

/** `--link [key]` takes the next word as its key, so `--link api` before the folder links a project named `api`. */
export function warnLinkKeyNamesFolder(
  options: { link?: string | boolean; folders?: readonly string[] },
  console: Console,
  cwd = process.cwd(),
): void {
  const { link } = options;
  if (typeof link !== 'string' || (options.folders?.length ?? 0) > 0) {
    return;
  }
  if (!isDirectory(resolve(cwd, link))) {
    return;
  }
  console.warn(
    `--link '${link}' is read as a project key, but a folder named '${link}' exists. To link that folder, put --link after it: sonar init ${link} --link.`,
  );
}

/** An intent only goes unused when the directory was already linked, which is never changed. */
export function warnIgnoredIntent(intent: InitIntent | undefined, console: Console): void {
  if (!intent) {
    return;
  }
  const relink =
    intent.kind === 'link' && intent.projectKey
      ? ` To link it to '${intent.projectKey}' instead, run 'sonar link ${intent.projectKey}'.`
      : '';
  console.warn(
    `--${intent.kind} ignored: this directory is already linked in ${SHARED_PROJECT_CONFIG_FILE_NAME}.${relink}`,
  );
}

/** A project root named on the command line: a directory of the repository, and its project's key unless left to be generated. */
export interface MonorepoRootOption {
  /** Forward-slash path relative to the repository root, without a leading `./`. */
  path: string;
  projectKey?: string;
}

/** Resolve all named folders before authentication or project creation. */
export function parseFolders(
  raw: readonly string[] = [],
  cwd = process.cwd(),
): {
  projectRoot: string;
  folders: MonorepoRootOption[];
} {
  const parsed = raw.map((arg) => parseFolder(arg, cwd));
  const first = parsed.at(0);
  if (!first) return { projectRoot: canonicalizePath(cwd), folders: [] };
  const repository = findGitRoot(first.resolved);
  const projectRoot = repository.isGit ? repository.gitRoot : first.resolved;
  for (const [index, folder] of parsed.entries()) {
    const earlier = parsed.slice(0, index);
    if (
      earlier.some(
        (other) => pathComparisonKey(other.resolved) === pathComparisonKey(folder.resolved),
      )
    ) {
      throw new InvalidOptionError(`Folder '${folder.path}' is named more than once.`);
    }
    if (folder.projectKey && earlier.some((other) => other.projectKey === folder.projectKey)) {
      throw new InvalidOptionError(
        `Folder arguments name project '${folder.projectKey}' more than once.`,
      );
    }
    const current = findGitRoot(folder.resolved);
    if (
      parsed.length > 1 &&
      (!repository.isGit ||
        !current.isGit ||
        pathComparisonKey(current.gitRoot) !== pathComparisonKey(projectRoot))
    ) {
      throw new InvalidOptionError('All folders must be in the same git repository.');
    }
  }
  return {
    projectRoot,
    folders: parsed.map(({ resolved, projectKey }) => ({
      path: toRelativePosixPath(resolved, projectRoot) || '.',
      projectKey,
    })),
  };
}

function parseFolder(raw: string, cwd: string): MonorepoRootOption & { resolved: string } {
  // A path can contain equals signs; only the last separator can introduce a key.
  const separator = raw.lastIndexOf('=');
  const keyed = separator >= 0 && !/[\\/]/.test(raw.slice(separator + 1));
  const path = keyed ? raw.slice(0, separator) : raw;
  if (!path || CONTROL_CHARACTERS.test(path)) {
    throw new InvalidOptionError(`Invalid folder '${raw}'.`);
  }
  const resolved = canonicalizePath(resolve(cwd, path));
  const kind = pathKind(resolved);
  if (kind === 'file') throw new InvalidOptionError(`'${path}' is a file, not a folder.`);
  if (kind !== 'directory') throw new InvalidOptionError(`Folder '${path}' does not exist.`);
  return {
    path,
    resolved,
    projectKey: keyed ? validateProjectKey(raw.slice(separator + 1), 'Folder key') : undefined,
  };
}

function pathKind(path: string): 'directory' | 'file' | 'missing' {
  try {
    return statSync(path).isDirectory() ? 'directory' : 'file';
  } catch {
    // Missing and unreadable paths both prevent onboarding.
    return 'missing';
  }
}

function isDirectory(path: string): boolean {
  return pathKind(path) === 'directory';
}

/** Removed options remain recognizable only to provide migration guidance. */
export function rejectRemovedFolderOptions(options: {
  path?: string;
  root?: readonly string[];
  monorepo?: boolean;
}): void {
  if (options.path !== undefined || options.root !== undefined || options.monorepo) {
    throw new InvalidOptionError(
      '--path, --root and --monorepo are no longer supported.',
      'Name the folders instead: sonar init services/api services/web',
    );
  }
}

export function validateDopSetting(
  dopSetting: string | undefined,
  connectionType: ResolvedAuth['connectionType'],
): void {
  if (dopSetting !== undefined && connectionType === 'cloud') {
    throw new InvalidOptionError('--dop-setting is only supported on SonarQube Server.');
  }
}
