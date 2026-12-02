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

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  assessWorkflowFiles,
  WORKFLOWS_DIR,
} from '@/commands/admin/onboard-ci/github/assessment.ts';
import { generateWorkflow, WORKFLOW_PATH } from '@/commands/admin/onboard-ci/github/templates.ts';
import {
  classifyExistingCiFile,
  classifyRootFiles,
  DEFAULT_CI_FILE,
} from '@/commands/admin/onboard-ci/gitlab/assessment.ts';
import { buildUpdatedCiYml, generateCiYml } from '@/commands/admin/onboard-ci/gitlab/templates.ts';
import { TriggerOn } from '@/commands/admin/onboard-ci/gitlab/types.ts';
import { localRepoFiles, type RepoFiles } from '@/commands/admin/onboard-ci/repo-files.ts';
import { hasExistingProjectAnalysis } from '@/commands/admin/onboard-ci/shared.ts';
import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { resolveGitBranchAtRepoRoot } from '@/core/host/git/branch.ts';
import { findGitRoot, getGitRemote } from '@/core/host/git/discover.ts';
import { tryRunGit } from '@/core/host/git/exec.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';
import { ComponentsClient } from '@/core/server/components.ts';
import { stripGitRemoteUrlUserinfo } from '@/core/server/git-remote-url.ts';
import type { SonarHttpClient } from '@/core/server/http-client.ts';
import type { Console } from '@/core/ui/console.ts';

import type { InitOutcome } from '../init-outcome.ts';
import { classifyRemoteHost } from '../remote-host.ts';

const SONAR_TOKEN = 'SONAR_TOKEN';
const ORIGIN_HEAD_PREFIX = 'origin/';

const GITLAB_JOB = {
  sonarTokenVarName: SONAR_TOKEN,
  triggerOn: TriggerOn.Both,
  allowFailure: false,
  scannerProperty: [],
};

const SKIP_REASONS: Record<string, string> = {
  ALREADY_CONFIGURED: 'the repository already has a SonarQube analysis configuration',
  WORKFLOW_COLLISION: `${WORKFLOW_PATH} already exists`,
  UNSUPPORTED_WORKFLOW: `${WORKFLOWS_DIR} contains a workflow that is not a regular file`,
  OTHER_CI_DETECTED: 'the repository uses another CI system',
  STAGE_NOT_IN_CI: `${DEFAULT_CI_FILE} defines no 'test' stage for the analysis job`,
};

/** The project the run mapped, and the directory it maps. */
interface CiTarget {
  projectRoot: string;
  /** Unknown in a dry run that would create the project. */
  projectKey?: string;
}

type CiPlan =
  | { kind: 'skip'; reason: string }
  | { kind: 'write'; root: string; platform: 'github'; path: string; defaultBranch: string }
  | { kind: 'write'; root: string; platform: 'gitlab'; path: string; existing: string | null };

type WritePlan = Extract<CiPlan, { kind: 'write' }>;

function skip(reason: string): CiPlan {
  return { kind: 'skip', reason };
}

function ciTarget(outcome: InitOutcome): CiTarget | undefined {
  switch (outcome.kind) {
    case 'linked':
    case 'bound':
      return { projectRoot: outcome.projectRoot, projectKey: outcome.projectKey };
    case 'dry-run': {
      const { action } = outcome;
      return action.type === 'link'
        ? { projectRoot: action.projectRoot, projectKey: action.projectKey }
        : { projectRoot: action.projectRoot };
    }
    case 'complete': // A run that changed nothing does not start writing files either.
    case 'monorepo': // One pipeline per root is not decided yet.
    case 'declined':
    case 'no-organization':
    case 'no-monorepo-roots':
      return undefined;
  }
}

/**
 * Writes the CI pipeline that analyzes the project the run mapped on SonarQube Server, unless the
 * repository already analyzes it. The files are left for the user to review, commit and push.
 */
export async function generateCiPipeline(
  outcome: InitOutcome,
  auth: ResolvedAuth,
  http: SonarHttpClient,
  console: Console,
  dryRun: boolean,
): Promise<void> {
  // SonarQube Cloud may analyze the project with Autoscan instead, which is not decided here yet.
  if (auth.connectionType === 'cloud') {
    return;
  }
  const target = ciTarget(outcome);
  if (!target) {
    return;
  }
  try {
    const plan = await planPipeline(target, http);
    if (plan.kind === 'skip') {
      console.info(`No CI pipeline was generated: ${plan.reason}.`);
      return;
    }
    const change = describeChange(plan);
    if (dryRun || target.projectKey === undefined) {
      console.info(`Would ${change.toDo}.`);
      return;
    }
    writePipeline(plan, target.projectKey, auth.serverUrl);
    console.success(`${change.done}.`);
    console.info(nextSteps(plan));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`No CI pipeline was generated: ${reason}`);
  }
}

async function planPipeline(target: CiTarget, http: SonarHttpClient): Promise<CiPlan> {
  const { gitRoot, isGit } = findGitRoot(target.projectRoot);
  if (!isGit) {
    return skip('the directory is not in a git repository');
  }
  // The pipeline runs from the repository root, so it would analyze more than the project's folder.
  if (canonicalizePath(gitRoot) !== canonicalizePath(target.projectRoot)) {
    return skip('the project is not at the root of the repository');
  }
  const files = localRepoFiles(gitRoot);
  const platform = await detectPlatform(gitRoot, files);
  if (!platform) {
    return skip('only GitHub Actions and GitLab CI pipelines can be generated');
  }
  const { projectKey } = target;
  if (projectKey && (await hasExistingProjectAnalysis(new ComponentsClient(http), projectKey))) {
    return skip(`project '${projectKey}' is already analyzed`);
  }
  return platform === 'github' ? planWorkflow(gitRoot, files) : planGitlabJob(gitRoot, files);
}

/** The remote's platform, or for a self-hosted one, the CI configuration already in the repository. */
async function detectPlatform(
  gitRoot: string,
  files: RepoFiles,
): Promise<'github' | 'gitlab' | undefined> {
  const remote = await getGitRemote(gitRoot);
  const host = classifyRemoteHost(remote ? stripGitRemoteUrlUserinfo(remote) : undefined);
  if (host === 'github' || host === 'gitlab') {
    return host;
  }
  if (host !== 'other' && host !== null) {
    return undefined;
  }
  if ((await files.readFile(DEFAULT_CI_FILE)) !== null) {
    return 'gitlab';
  }
  return (await files.listDirectory(WORKFLOWS_DIR)).length > 0 ? 'github' : undefined;
}

async function planWorkflow(gitRoot: string, files: RepoFiles): Promise<CiPlan> {
  const filesSkip = await assessWorkflowFiles(files);
  if (filesSkip) {
    return skip(SKIP_REASONS[filesSkip]);
  }
  const defaultBranch = await resolveDefaultBranch(gitRoot);
  if (!defaultBranch) {
    return skip('the default branch of the repository could not be determined');
  }
  return { kind: 'write', root: gitRoot, platform: 'github', path: WORKFLOW_PATH, defaultBranch };
}

/** A clone records the remote's default branch; a repository that was never cloned has only its own. */
async function resolveDefaultBranch(gitRoot: string): Promise<string | undefined> {
  const remoteHead = (
    await tryRunGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], gitRoot)
  )?.trim();
  if (remoteHead?.startsWith(ORIGIN_HEAD_PREFIX)) {
    return remoteHead.slice(ORIGIN_HEAD_PREFIX.length);
  }
  return resolveGitBranchAtRepoRoot(gitRoot);
}

async function planGitlabJob(gitRoot: string, files: RepoFiles): Promise<CiPlan> {
  const existing = (await files.readFile(DEFAULT_CI_FILE)) || null;
  const filesSkip =
    existing === null
      ? classifyRootFiles(new Set((await files.listDirectory('')).map(({ name }) => name)))
      : classifyExistingCiFile(existing, DEFAULT_CI_FILE, { fromTemplate: false });
  if (filesSkip) {
    return skip(SKIP_REASONS[filesSkip.reason] ?? filesSkip.reason);
  }
  return { kind: 'write', root: gitRoot, platform: 'gitlab', path: DEFAULT_CI_FILE, existing };
}

function describeChange(plan: WritePlan): { toDo: string; done: string } {
  if (plan.platform === 'github') {
    const what = `${plan.path} to run the SonarQube analysis in GitHub Actions`;
    return { toDo: `create ${what}`, done: `Created ${what}` };
  }
  if (plan.existing === null) {
    const what = `${plan.path} with a SonarQube analysis job`;
    return { toDo: `create ${what}`, done: `Created ${what}` };
  }
  const what = `a SonarQube analysis job to ${plan.path}`;
  return { toDo: `add ${what}`, done: `Added ${what}` };
}

function writePipeline(plan: WritePlan, projectKey: string, serverUrl: string): void {
  const content =
    plan.platform === 'github'
      ? generateWorkflow(projectKey, serverUrl, plan.defaultBranch)
      : buildUpdatedCiYml(
          plan.existing,
          generateCiYml(projectKey, serverUrl, GITLAB_JOB, plan.existing === null),
        );
  const file = join(plan.root, plan.path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function nextSteps(plan: WritePlan): string {
  const secret =
    plan.platform === 'github'
      ? `the repository secret ${SONAR_TOKEN}`
      : `the CI/CD variable ${SONAR_TOKEN}`;
  return `Next: add a SonarQube analysis token as ${secret}, review ${plan.path}, then commit and push it.`;
}
