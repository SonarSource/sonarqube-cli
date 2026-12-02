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

import * as yaml from 'js-yaml';

import { hasSonarAnalysis } from '../ci-detection.ts';
import { GITLAB_DEFAULT_STAGES, GITLAB_IMPLICIT_STAGES, SkipReason } from './types.ts';

export const DEFAULT_CI_FILE = '.gitlab-ci.yml';
const SONAR_PROJECT_PROPERTIES = 'sonar-project.properties';

enum OtherCiMarker {
  Jenkinsfile = 'Jenkinsfile',
  AzurePipelines = 'azure-pipelines.yml',
  CircleCi = '.circleci',
  TravisCi = '.travis.yml',
}

export interface CiFileSkip {
  reason: SkipReason;
  message?: string;
}

/** How the job is added: from the job template, or generated in the given stage. */
export interface CiJobShape {
  stage?: string;
  fromTemplate: boolean;
}

function stageConflicts(existingCiContent: string, requestedStage: string): boolean {
  if (GITLAB_IMPLICIT_STAGES.has(requestedStage)) return false;
  try {
    const parsed = yaml.load(existingCiContent);
    if (parsed == null || typeof parsed !== 'object') return false;
    const stages = (parsed as Record<string, unknown>).stages;
    if (!Array.isArray(stages)) return !GITLAB_DEFAULT_STAGES.has(requestedStage);
    return !stages.includes(requestedStage);
  } catch {
    return false;
  }
}

/**
 * Why the repository's files rule out adding the job, if they do. `existingCi` is the CI file's
 * content, or null when there is none; `rootFiles` are the names at the repository root.
 */
export function classifyCiFiles(
  existingCi: string | null,
  ciFilePath: string,
  rootFiles: ReadonlySet<string>,
  job: CiJobShape,
): CiFileSkip | null {
  if (existingCi === null) {
    return classifyRootFiles(rootFiles);
  }
  // As on GitHub, the properties file means the repository is analyzed whatever its CI file holds.
  if (rootFiles.has(SONAR_PROJECT_PROPERTIES)) {
    return { reason: SkipReason.AlreadyConfigured };
  }
  return classifyExistingCiFile(existingCi, ciFilePath, job);
}

function classifyExistingCiFile(
  existingCi: string,
  ciFilePath: string,
  job: CiJobShape,
): CiFileSkip | null {
  if (hasSonarAnalysis(existingCi)) {
    return { reason: SkipReason.AlreadyConfigured };
  }

  // In --job-template mode, the job's stage (and everything else about its shape) is the
  // customer's own responsibility, so we don't pre-flight-check it against the repo's
  // existing pipeline — an MR gets opened and any conflict is caught in review, same as
  // any hand-written CI change would be.
  if (job.fromTemplate) {
    return null;
  }

  const effectiveStage = job.stage ?? 'test';
  if (stageConflicts(existingCi, effectiveStage)) {
    return {
      reason: SkipReason.StageNotInCi,
      message: `skipped (stage '${effectiveStage}' not defined in ${ciFilePath})`,
    };
  }

  return null;
}

function classifyRootFiles(rootFiles: ReadonlySet<string>): CiFileSkip | null {
  if (Object.values(OtherCiMarker).some((f) => rootFiles.has(f))) {
    return { reason: SkipReason.OtherCiDetected };
  }
  if (rootFiles.has(SONAR_PROJECT_PROPERTIES)) {
    return { reason: SkipReason.AlreadyConfigured };
  }
  return null;
}
