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

import { FolderSelectionCancelledError } from '@/commands/link/choose-folder.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import { resolveProjectTarget } from '@/core/project-discovery/link-target.ts';
import { resolveContainedPath } from '@/core/project-discovery/shared-project-config.ts';

import { OnboardingCancelledError, requireAnswer } from '../answer.ts';
import type { InitPath } from '../init-outcome.ts';
import { generateProjectProposal } from '../key-proposal.ts';
import type { MonorepoRootOption } from '../options.ts';
import type { DetectDeps } from './detect.ts';
import { pickFolders } from './folder-selection.ts';

type BoundSeveralPath = Extract<InitPath, { path: 'bound-several' }>;

const LEAVE_OUT = '';

/**
 * Pairs each project bound to the repository with the folder it analyzes, as `--root <folder>=<key>`
 * would. Never creates a project: a folder the user leaves without one is not onboarded.
 */
export async function assignBoundProjects(
  { projectRoot, remote, projectKeys }: BoundSeveralPath,
  deps: DetectDeps,
): Promise<MonorepoRootOption[]> {
  const { console } = deps;
  if (!deps.interactive) {
    const keyList = projectKeys.map((key) => '  ' + key).join('\n');
    throw new CommandFailedError(
      `This repo has ${projectKeys.length} SonarQube projects. Name the folder of each: sonar init --monorepo --root <folder>=<key> ...\n${keyList}`,
    );
  }
  console.info(`This repo has ${projectKeys.length} SonarQube projects: ${projectKeys.join(', ')}`);
  const folders = await pickBoundFolders(projectRoot, deps);
  const { targetDir } = await resolveProjectTarget(projectRoot);

  // Matched first, so a folder asked about later is never offered a key another folder generates.
  const remaining = new Set(projectKeys);
  const keyed = folders.map(({ path }) => {
    const resolved = resolveContainedPath(targetDir, path) ?? targetDir;
    const generated = generateProjectProposal(resolved, remote, deps.auth.orgKey).projectKey;
    const matched = remaining.delete(generated);
    return { path, projectKey: matched ? generated : undefined };
  });

  // One folder's prompt finishes before the next starts, and sees the keys taken so far.
  return keyed.reduce(async (previous, { path, projectKey }) => {
    const roots = await previous;
    const chosen = projectKey ?? (await chooseBoundProject(path, remaining, deps));
    if (chosen) {
      remaining.delete(chosen);
      roots.push({ path, projectKey: chosen });
    }
    return roots;
  }, Promise.resolve<MonorepoRootOption[]>([]));
}

async function pickBoundFolders(
  projectRoot: string,
  deps: DetectDeps,
): Promise<MonorepoRootOption[]> {
  try {
    const selection = await pickFolders(projectRoot, true, deps);
    return selection.kind === 'monorepo' ? selection.roots : [{ path: '.' }];
  } catch (error) {
    throw error instanceof FolderSelectionCancelledError ? new OnboardingCancelledError() : error;
  }
}

/** Null when the user leaves the folder out, or every bound project already has a folder. */
async function chooseBoundProject(
  path: string,
  remaining: ReadonlySet<string>,
  { console }: DetectDeps,
): Promise<string | null> {
  if (remaining.size === 0) {
    console.warn(
      `${path} was left out: every SonarQube project of this repo already has a folder.`,
    );
    return null;
  }
  // The prompt answers null when cancelled, so leaving the folder out is the empty key.
  const choice = requireAnswer(
    await console.selectPrompt(`Choose the SonarQube project for ${path}`, [
      ...[...remaining].map((key) => ({ value: key, label: key })),
      { value: LEAVE_OUT, label: 'Leave this folder out' },
    ]),
  );
  return choice === LEAVE_OUT ? null : choice;
}
