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

import { join, relative } from 'node:path';

import {
  type ChooseFoldersOptions,
  FolderSelectionCancelledError,
} from '@/commands/link/choose-folder.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import { findGitRoot } from '@/core/host/git/discover.ts';
import { tryRunGit } from '@/core/host/git/exec.ts';
import { canonicalizePath, normalizePath } from '@/core/io/fs-utils.ts';
import logger from '@/core/observability/logger.ts';
import { relativeProjectPath, resolveProjectTarget } from '@/core/project-discovery/link-target.ts';
import { resolveContainedPath } from '@/core/project-discovery/shared-project-config.ts';

import { OnboardingCancelledError, requireAnswer } from '../answer.ts';
import type { InitPath } from '../init-outcome.ts';
import { generateProjectProposal, keySegment } from '../key-proposal.ts';
import type { MonorepoRootOption } from '../options.ts';
import type { DetectDeps } from './detect.ts';
import { pickMonorepoRoots } from './folder-selection.ts';
import { canBindNewRoots } from './monorepo-bind.ts';

type BoundSeveralPath = Extract<InitPath, { path: 'bound-several' }>;

const LEAVE_OUT = '';
// Keys never contain a space, so neither choice can collide with a project key.
const CREATE_NEW = ' create';

/**
 * Pairs each project bound to the repository with the folder it analyzes, as `<folder>=<key>`
 * would. A folder the user gives no bound project may get a new one: it is returned without a key,
 * as a bare `<folder>` is, and the monorepo run creates it. Projects `.sonar-config.json`
 * already maps keep their folder.
 */
export async function assignBoundProjects(
  { projectRoot, remote, projectKeys, linked }: BoundSeveralPath,
  deps: DetectDeps,
  selectedRoot?: string,
): Promise<MonorepoRootOption[]> {
  const { console } = deps;
  const linkedKeys = new Set(linked.map(({ projectKey }) => projectKey));
  const missing = projectKeys.filter((key) => !linkedKeys.has(key));
  if (!deps.interactive && selectedRoot === undefined) {
    const keyList = missing.map((key) => '  ' + key).join('\n');
    throw new CommandFailedError(
      `${describeBound(projectKeys.length, missing.length)}. Name the folder of each: sonar init <folder>=<key> ...\n${keyList}`,
    );
  }
  console.info(`${describeBound(projectKeys.length, missing.length)}: ${listKeys(missing)}`);
  const boundKeyOf = boundKeyFinder(missing, remote, deps);
  const { targetDir } = await resolveProjectTarget(projectRoot);
  const folders =
    selectedRoot === undefined
      ? await pickBoundFolders(
          projectRoot,
          {
            suggestProject: boundKeyOf,
            expandFolder: await parentsOfBoundFolders(projectRoot, missing, boundKeyOf),
          },
          deps,
        )
      : [{ path: relativeProjectPath(targetDir, selectedRoot) }];
  const linkedKeyOf = new Map(
    linked.map(({ projectKey, projectRoot: root }) => [canonicalizePath(root), projectKey]),
  );

  // Matched first, so a folder asked about later is never offered a key another folder generates.
  const remaining = new Set(missing);
  // `--link` never creates a project, and binding a new folder is creating one.
  const canCreate = deps.intent?.kind !== 'link' && canBindNewRoots(remote);
  const keyed = folders.map(({ path }) => {
    const resolved = canonicalizePath(resolveContainedPath(targetDir, path) ?? targetDir);
    const recorded = linkedKeyOf.get(resolved);
    if (recorded) {
      return { path, projectKey: recorded };
    }
    const generated = boundKeyOf(resolved);
    const matched = generated !== undefined && remaining.delete(generated);
    return { path, projectKey: matched ? generated : undefined };
  });

  if (!deps.interactive && keyed.some(({ projectKey }) => projectKey === undefined)) {
    throw new CommandFailedError(
      'The folder does not match a bound project. Name its project with sonar init <folder>=<key>.',
    );
  }

  // One folder's prompt finishes before the next starts, and sees the keys taken so far.
  const roots = await keyed.reduce(async (previous, { path, projectKey }) => {
    const assigned = await previous;
    const chosen = projectKey ?? (await chooseBoundProject(path, remaining, canCreate, deps));
    if (chosen === CREATE_NEW) {
      assigned.push({ path });
    } else if (chosen) {
      remaining.delete(chosen);
      assigned.push({ path, projectKey: chosen });
    }
    return assigned;
  }, Promise.resolve<MonorepoRootOption[]>([]));
  warnUnassigned([...remaining], console);
  return roots;
}

/** `This repo has 3 SonarQube projects`, saying how many lack a folder when some have one. */
function describeBound(total: number, missing: number): string {
  const bound = `This repo has ${total} SonarQube projects`;
  if (missing === total) {
    return bound;
  }
  return `${bound}, and ${missing} ${missing === 1 ? 'has' : 'have'} no folder here`;
}

/** A monorepo can bind hundreds of projects, so a sentence names the first few and counts the rest. */
function listKeys(keys: readonly string[], max = 5): string {
  const shown = keys.slice(0, max).join(', ');
  const more = keys.length - max;
  return more > 0 ? `${shown}, …and ${more} more` : shown;
}

/** The bound key a folder generates, if any; cached, since the tree asks again for each folder it shows. */
function boundKeyFinder(
  projectKeys: readonly string[],
  remote: string,
  { auth }: DetectDeps,
): (folder: string) => string | undefined {
  const bound = new Set(projectKeys);
  const cache = new Map<string, string | undefined>();
  return (folder) => {
    // The key hashes the path from the git root, so `/var` and `/private/var` must agree.
    const canonical = canonicalizePath(folder);
    if (!cache.has(canonical)) {
      const { projectKey } = generateProjectProposal(canonical, remote, auth.orgKey);
      cache.set(canonical, bound.has(projectKey) ? projectKey : undefined);
    }
    return cache.get(canonical);
  };
}

/**
 * Which folders to open so every folder a missing project's key names is in view. Git lists the
 * files it tracks and the untracked ones it does not ignore, so a moved or new folder counts and
 * `node_modules` never does. A folder git cannot see is still ticked once its parent is opened.
 */
async function parentsOfBoundFolders(
  projectRoot: string,
  keys: readonly string[],
  boundKeyOf: (folder: string) => string | undefined,
): Promise<(folder: string) => boolean> {
  const { gitRoot, isGit } = findGitRoot(projectRoot);
  const files = isGit && keys.length > 0 ? await listRepositoryFiles(gitRoot) : [];
  const parents = new Set<string>();
  for (const folder of foldersOf(files)) {
    // A key holds its folder's name, so only a folder whose name fits one is worth hashing.
    const name = `${keySegment(folder.slice(folder.lastIndexOf('/') + 1))}-`;
    if (keys.some((key) => key.includes(name)) && boundKeyOf(join(gitRoot, folder))) {
      for (let end = folder.indexOf('/'); end > 0; end = folder.indexOf('/', end + 1)) {
        parents.add(folder.slice(0, end));
      }
    }
  }
  const root = canonicalizePath(gitRoot);
  return (folder) => parents.has(normalizePath(relative(root, canonicalizePath(folder))));
}

/** Paths relative to the git root; none when git fails, so the tree opens as it would without it. */
async function listRepositoryFiles(gitRoot: string): Promise<string[]> {
  try {
    const args = ['ls-files', '--cached', '--others', '--exclude-standard', '-z'];
    return (await tryRunGit(args, gitRoot))?.split('\0') ?? [];
  } catch (error) {
    // Only a timeout throws.
    logger.debug(`Could not list the repository's files: ${(error as Error).message}`);
    return [];
  }
}

/** Every folder that holds one of `files`, at any depth, each once. */
function foldersOf(files: readonly string[]): Set<string> {
  const folders = new Set<string>();
  for (const file of files) {
    // Walking up stops at a folder already seen: its parents were added with it.
    for (let end = file.lastIndexOf('/'); end > 0; end = file.lastIndexOf('/', end - 1)) {
      const folder = file.slice(0, end);
      if (folders.has(folder)) {
        break;
      }
      folders.add(folder);
    }
  }
  return folders;
}

async function pickBoundFolders(
  projectRoot: string,
  options: Pick<ChooseFoldersOptions, 'suggestProject' | 'expandFolder'>,
  deps: DetectDeps,
): Promise<MonorepoRootOption[]> {
  try {
    return await pickMonorepoRoots(projectRoot, options, deps);
  } catch (error) {
    throw error instanceof FolderSelectionCancelledError ? new OnboardingCancelledError() : error;
  }
}

/**
 * A bound project nobody gave a folder is not onboarded. A checkout may leave projects out on
 * purpose, so the warning says how to add them without assuming it is a mistake.
 */
export function warnUnassigned(keys: readonly string[], console: DetectDeps['console']): void {
  if (keys.length === 0) {
    return;
  }
  const one = keys.length === 1;
  const subject = one
    ? '1 SonarQube project of this repo has'
    : `${keys.length} SonarQube projects of this repo have`;
  const [folder, them] = one ? ['its folder', 'it'] : ['their folders', 'them'];
  console.warn(
    `${subject} no folder here: ${listKeys(keys)}. If that is not intentional, run 'sonar init' to choose ${folder}, or name ${them} with 'sonar init <folder>=<key>'.`,
  );
}

/** A bound key, `CREATE_NEW`, or null when the user leaves the folder out or nothing can be chosen. */
async function chooseBoundProject(
  path: string,
  remaining: ReadonlySet<string>,
  canCreate: boolean,
  { console }: DetectDeps,
): Promise<string | null> {
  if (remaining.size === 0 && !canCreate) {
    console.warn(
      `${path} was left out: every SonarQube project of this repo already has a folder.`,
    );
    return null;
  }
  // The prompt answers null when cancelled, so leaving the folder out is the empty key.
  const choice = requireAnswer(
    await console.selectPrompt(`Choose the SonarQube project for ${path}`, [
      ...[...remaining].map((key) => ({ value: key, label: key })),
      ...(canCreate ? [{ value: CREATE_NEW, label: 'Create a new project for this folder' }] : []),
      { value: LEAVE_OUT, label: 'Leave this folder out' },
    ]),
  );
  return choice === LEAVE_OUT ? null : choice;
}
