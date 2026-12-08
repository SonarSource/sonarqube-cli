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

import { InvalidOptionError } from '@/core/commands/command-error.ts';
import { ProjectsClient } from '@/core/server/projects.ts';

import type { InitOutcome, NoProjectPath } from '../init-outcome.ts';
import { generateProjectProposal } from '../key-proposal.ts';
import type { DetectDeps } from './detect.ts';
import { runLinkExisting } from './link-existing.ts';

const NO_PROJECT = 'No SonarQube project exists for this directory yet.';

/** A completed lookup found no project the selected onboarding mode can use. */
export class NoProjectAvailableError extends InvalidOptionError {
  constructor(error: InvalidOptionError) {
    super(error.message, error.remediationHint);
    this.name = 'NoProjectAvailableError';
  }
}

export interface NoProjectResult {
  outcome: InitOutcome;
  /** A project was found under the generated key and offered for linking. */
  offeredLink: boolean;
}

/**
 * Nothing binds the repository to a project and no new one is bound to it. A project an earlier
 * run created under the key generated for this directory is offered for linking; otherwise the
 * run ends without creating anything, and says how to link an existing project.
 */
export async function runNoProject(
  path: NoProjectPath,
  deps: DetectDeps,
): Promise<NoProjectResult> {
  const { projectRoot, remote, remoteUnbound } = path;
  const existingKey = await findProjectUnderGeneratedKey(projectRoot, remote, deps);
  if (existingKey) {
    deps.telemetry?.project(0)?.setPath('link_existing');
    const outcome = await runLinkExisting(
      { path: 'link-existing', projectRoot, remote, projectKey: existingKey, remoteUnbound },
      deps,
    );
    return { outcome, offeredLink: true };
  }
  return { outcome: reportNoProject(deps), offeredLink: false };
}

/** Key of the project an earlier run created for this directory; a failed lookup throws. */
export async function findProjectUnderGeneratedKey(
  projectRoot: string,
  remote: string | undefined,
  { auth, http }: Pick<DetectDeps, 'auth' | 'http'>,
): Promise<string | undefined> {
  const { projectKey } = generateProjectProposal(projectRoot, remote, auth.orgKey);
  const existing = await new ProjectsClient(http).findProject(projectKey, auth.orgKey).orThrow();
  return existing?.key;
}

function noProjectOptions(orgKey: string | undefined): InvalidOptionError {
  const where = orgKey === undefined ? '' : ` in ${orgKey}`;
  return new InvalidOptionError(
    'No Sonar project exists for this directory yet.',
    [
      'Link an existing project:   sonar init --link <key>',
      'Create one bound to the repo: sonar init --bind   (not possible here: no git remote)',
      `Your token can't create projects${where}. Ask an admin, or create it in the UI and link it.`,
    ].join('\n  → '),
  );
}

function reportNoProject({ auth, console, interactive, intent }: DetectDeps): InitOutcome {
  if (intent?.kind === 'link') {
    throw new NoProjectAvailableError(
      new InvalidOptionError(
        '--link found no SonarQube project for this directory.',
        'Name the project with --link <key>.',
      ),
    );
  }
  // A run without a terminal binds whenever it can, so only linking a named project is left.
  if (!interactive) {
    throw new NoProjectAvailableError(noProjectOptions(auth.orgKey));
  }
  console.info(
    `${NO_PROJECT} Creating a project without repository binding is not supported.`,
    'stderr',
  );
  console.info("Run 'sonar init --link <key>' to link an existing project.", 'stderr');
  return { kind: 'declined' };
}
