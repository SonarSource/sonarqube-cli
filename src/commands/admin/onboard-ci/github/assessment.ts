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

import { CommandFailedError } from '@/core/commands/command-error.ts';

import { hasSonarAnalysis, hasSonarProjectProperties } from '../ci-detection.ts';
import type { RepoFiles } from '../repo-files.ts';
import { WORKFLOW_PATH } from './templates.ts';

export const WORKFLOWS_DIR = '.github/workflows';

export type WorkflowFilesSkipReason =
  'ALREADY_CONFIGURED' | 'WORKFLOW_COLLISION' | 'UNSUPPORTED_WORKFLOW';

/** Why the repository's files rule out adding the generated workflow, if they do. */
export async function assessWorkflowFiles(
  files: RepoFiles,
): Promise<WorkflowFilesSkipReason | undefined> {
  if (await hasSonarProjectProperties(files)) {
    return 'ALREADY_CONFIGURED';
  }
  const workflows = await files.listDirectory(WORKFLOWS_DIR);
  if (workflows.some((entry) => entry.path === WORKFLOW_PATH)) {
    return 'WORKFLOW_COLLISION';
  }
  for (const entry of workflows.filter((entry) => /\.ya?ml$/i.test(entry.name))) {
    if (entry.type !== 'file') {
      return 'UNSUPPORTED_WORKFLOW';
    }
    // One at a time: the first workflow with an analysis answers, and GitHub reads are rate limited.
    const content = await files.readFile(entry.path);
    if (content === null) {
      throw new CommandFailedError(
        `Workflow '${entry.path}' disappeared during assessment; run onboarding again.`,
      );
    }
    if (hasSonarAnalysis(content)) {
      return 'ALREADY_CONFIGURED';
    }
  }
  return undefined;
}
