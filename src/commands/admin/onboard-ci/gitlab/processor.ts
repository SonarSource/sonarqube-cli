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

import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import type { GitLabClient, GitLabRepo, GitLabTreeEntry } from '@/core/gitlab/client.ts';
import { GitLabApiError } from '@/core/gitlab/client.ts';
import { HTTP_STATUS_BAD_REQUEST } from '@/core/server/http-constants.ts';

import { deleteBranchUnlessRequestOpen } from '../branch-guard.ts';
import { hasExistingProjectAnalysis } from '../shared.ts';
import type { OnboardCiSqsClient } from '../sqs-api.ts';
import {
  type CiFileSkip,
  classifyExistingCiFile,
  classifyRootFiles,
  DEFAULT_CI_FILE,
} from './assessment.ts';
import {
  buildUpdatedCiYml,
  generateCiYml,
  generateMrDescription,
  generateTemplateMrDescription,
  renderJobTemplate,
} from './templates.ts';
import type { OnboardCiGitlabOptions } from './types.ts';
import { SkipReason } from './types.ts';

const CI_BRANCH = 'sonar/add-sonar-analysis-job';

export type RepoWithBranch = GitLabRepo & { default_branch: string };

export interface ProcessRepoContext {
  gitlab: GitLabClient;
  sqs: OnboardCiSqsClient;
  dopSettingId: string;
  auth: ResolvedAuth;
  options: OnboardCiGitlabOptions;
  /** Raw content of --job-template, read and validated once up front. */
  jobTemplateContent?: string;
}

export type RepoClassification =
  | { outcome: 'skip'; reason: SkipReason; message?: string; prUrl?: string }
  | {
      outcome: 'proceed';
      ciFilePath: string;
      existingCi: string | null;
      projectKey: string;
    };

export type ExecuteResult =
  | { outcome: 'opened'; projectKey: string; prUrl: string; created: boolean }
  | Extract<RepoClassification, { outcome: 'skip' }>;

function isBranchAlreadyExistsError(err: unknown): boolean {
  return (
    err instanceof GitLabApiError &&
    err.status === HTTP_STATUS_BAD_REQUEST &&
    err.body.includes('Branch already exists')
  );
}

function toSkip(skip: CiFileSkip | null): RepoClassification | null {
  return skip && { outcome: 'skip', ...skip };
}

/** Root-file checks for a repo without a CI config file yet. */
async function classifyNewRepo(
  ctx: ProcessRepoContext,
  repo: RepoWithBranch,
): Promise<RepoClassification | null> {
  const treeEntries = await ctx.gitlab.listRepoTree(repo.id, repo.default_branch);
  return toSkip(classifyRootFiles(new Set(treeEntries.map((f: GitLabTreeEntry) => f.name))));
}

export async function assessRepo(
  ctx: ProcessRepoContext,
  repo: RepoWithBranch,
  bindingMap: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<RepoClassification> {
  const projectKeys = bindingMap.get(String(repo.id));
  if (!projectKeys?.size) {
    return {
      outcome: 'skip',
      reason: SkipReason.NotInSonarQube,
    };
  }
  if (projectKeys.size > 1) {
    return {
      outcome: 'skip',
      reason: SkipReason.MultipleProjectKeys,
    };
  }
  const [existingProjectKey] = projectKeys;

  if (await hasExistingProjectAnalysis(ctx.sqs.components, existingProjectKey)) {
    return {
      outcome: 'skip',
      reason: SkipReason.AlreadyConfigured,
    };
  }

  const ciConfigPath = await ctx.gitlab.getProjectCiConfigPath(repo.id);
  if (ciConfigPath?.includes('@')) {
    return {
      outcome: 'skip',
      reason: SkipReason.CustomCiConfigPath,
      message: `skipped (external CI config: ${ciConfigPath})`,
    };
  }
  const ciFilePath = ciConfigPath ?? DEFAULT_CI_FILE;

  const rawCi = await ctx.gitlab.getFileContent(repo.id, ciFilePath, repo.default_branch);
  const existingCi = rawCi === '' ? null : rawCi;

  const skip =
    existingCi !== null
      ? toSkip(
          classifyExistingCiFile(existingCi, ciFilePath, {
            stage: ctx.options.stage,
            fromTemplate: Boolean(ctx.jobTemplateContent),
          }),
        )
      : await classifyNewRepo(ctx, repo);
  if (skip) {
    return skip;
  }

  const openMrs = await ctx.gitlab.listOpenMergeRequests(repo.id, CI_BRANCH);
  if (openMrs.length > 0) {
    return {
      outcome: 'skip',
      reason: SkipReason.MrAlreadyOpen,
      prUrl: openMrs[0].web_url,
    };
  }

  return { outcome: 'proceed', ciFilePath, existingCi, projectKey: existingProjectKey };
}

export async function executeRepo(
  ctx: ProcessRepoContext,
  repo: RepoWithBranch,
  bindingMap: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<ExecuteResult> {
  const assessment = await assessRepo(ctx, repo, bindingMap);
  if (assessment.outcome !== 'proceed') {
    return assessment;
  }
  const { ciFilePath, existingCi, projectKey } = assessment;

  try {
    await ctx.gitlab.createBranch(repo.id, CI_BRANCH);
  } catch (err) {
    if (isBranchAlreadyExistsError(err)) {
      const prUrl = await deleteBranchUnlessRequestOpen({
        getOpenRequestUrl: async () => {
          const openMrs = await ctx.gitlab.listOpenMergeRequests(repo.id, CI_BRANCH);
          return openMrs[0]?.web_url;
        },
        deleteBranch: () => ctx.gitlab.deleteBranch(repo.id, CI_BRANCH),
      });
      if (prUrl) {
        return {
          outcome: 'skip',
          reason: SkipReason.MrAlreadyOpen,
          prUrl,
        };
      }
      await ctx.gitlab.createBranch(repo.id, CI_BRANCH);
    } else {
      throw err;
    }
  }

  const ciYml = ctx.jobTemplateContent
    ? renderJobTemplate(ctx.jobTemplateContent, projectKey)
    : generateCiYml(projectKey, ctx.auth.serverUrl, ctx.options, existingCi === null);
  const updatedCi = buildUpdatedCiYml(existingCi, ciYml);
  if (existingCi === null) {
    await ctx.gitlab.createFile(
      repo.id,
      ciFilePath,
      CI_BRANCH,
      updatedCi,
      `Add ${ciFilePath} with SonarQube analysis`,
    );
  } else {
    await ctx.gitlab.updateFile(
      repo.id,
      ciFilePath,
      CI_BRANCH,
      updatedCi,
      'Add SonarQube analysis job',
    );
  }

  const mrDescription = ctx.jobTemplateContent
    ? generateTemplateMrDescription(projectKey, ciFilePath)
    : generateMrDescription(
        projectKey,
        ctx.auth.serverUrl,
        ciFilePath,
        ctx.options.sonarTokenVarName,
        ctx.options.triggerOn,
      );

  const prUrl = await ctx.gitlab.createMergeRequest(
    repo.id,
    CI_BRANCH,
    repo.default_branch,
    'Configure SonarQube CI analysis',
    mrDescription,
  );

  return { outcome: 'opened', projectKey, prUrl, created: true };
}
