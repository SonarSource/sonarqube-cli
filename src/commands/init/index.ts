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

import { resolve } from 'node:path';

import { OrganizationCreationDeclined } from '@/commands/auth/organization.ts';
import { findInstalledIntegrationIds } from '@/commands/integrate/_common/installed-integrations.ts';
import { FolderSelectionCancelledError } from '@/commands/link/choose-folder.ts';
import {
  chooseProjectKey,
  ProjectSelectionCancelledError,
} from '@/commands/link/choose-project.ts';
import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { InvalidOptionError } from '@/core/commands/command-error.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { relativeProjectPath, resolveProjectTarget } from '@/core/project-discovery/link-target.ts';
import { SonarHttpClient } from '@/core/server/http-client.ts';
import { ProjectsClient } from '@/core/server/projects.ts';
import type { Console } from '@/core/ui/console.ts';

import { OnboardingCancelledError } from './answer.ts';
import { describeSetupTarget, InitGuide } from './guide.ts';
import type { InitOutcome, InitPath, NoProjectPath } from './init-outcome.ts';
import {
  type InitIntent,
  MISSING_PROJECT_HINT,
  type MonorepoRootOption,
  parseFolders,
  rejectRemovedFolderOptions,
  validateDopSetting,
  validateIntentOptions,
  warnIgnoredIntent,
  warnLinkKeyNamesFolder,
} from './options.ts';
import { renderInitOutcome, showWorkspaceHint } from './output.ts';
import { resolveInitAuth } from './steps/auth.ts';
import { runBoundNew } from './steps/bind.ts';
import { assignBoundProjects } from './steps/bound-projects.ts';
import { generateCiPipeline } from './steps/ci-pipeline.ts';
import { type DetectDeps, detectInitPath } from './steps/detect.ts';
import { pickMonorepoRoots } from './steps/folder-selection.ts';
import { offerIntegrate } from './steps/integrate.ts';
import { runLinkExisting } from './steps/link-existing.ts';
import { findLinkedProjectIssues, isUnavailable } from './steps/linked-projects.ts';
import { runMonorepo } from './steps/monorepo.ts';
import { runNoProject } from './steps/no-project.ts';
import { hasWorkspaceMarkers } from './steps/workspace-markers.ts';
import type { InitPathId } from './telemetry/init-telemetry.ts';
import {
  describeInitRun,
  InitTelemetryRecorder,
  type ProjectInitRecorder,
} from './telemetry/init-telemetry-recorder.ts';

export interface InitOptions {
  folders?: string[];
  path?: string;
  nonInteractive?: boolean;
  monorepo?: boolean;
  root?: string[];
  /** `true` for a bare `--link`, the key for `--link <key>`. */
  link?: string | boolean;
  bind?: boolean;
  dopSetting?: string;
  dryRun?: boolean;
}

/**
 * Signs in, resolves the organization, detects the project and selects the onboarding path.
 * It runs `bound-new`, `link-existing` and `no-project`. It keeps everything it completed:
 * running it again resumes from whatever is already in place.
 */
export async function init(options: InitOptions, ctx: CommandInvocationContext): Promise<void> {
  const interactive = !options.nonInteractive && ctx.console.canPrompt();
  const dryRun = options.dryRun === true;
  const telemetry = new InitTelemetryRecorder();
  const session: { auth?: ResolvedAuth } = {};
  let projectRoot: string | undefined;
  // Argument errors are init failures too, so the validation runs inside the telemetry scope.
  try {
    // Marked before validation and sign-in, so a several-folder run that fails early still counts.
    if ((options.folders?.length ?? 0) > 1) telemetry.markMonorepo();
    rejectRemovedFolderOptions(options);
    const parsed = parseFolders(options.folders);
    const single = parsed.folders.length === 1 ? parsed.folders.at(0) : undefined;
    if (
      parsed.folders.length === 1 &&
      parsed.folders.at(0)?.projectKey &&
      typeof options.link === 'string'
    ) {
      throw new InvalidOptionError('Name the project once: either <folder>=<key> or --link <key>.');
    }
    validateIntentOptions({ ...options, monorepo: parsed.folders.length > 1 });
    warnLinkKeyNamesFolder(options, ctx.console);
    if (single?.projectKey && options.bind) {
      ctx.console.warn(
        `--bind will not create a project: ${single.path}=${single.projectKey} names an existing project to link.`,
      );
    }
    projectRoot = single ? resolve(parsed.projectRoot, single.path) : parsed.projectRoot;
    options = {
      ...options,
      monorepo: parsed.folders.length > 1,
      link: single?.projectKey ?? options.link,
      bind: single?.projectKey ? undefined : options.bind,
    };
    await onboard(options, ctx, {
      interactive,
      dryRun,
      telemetry,
      session,
      projectRoot,
      folders: parsed.folders,
      explicitProjectKey: single?.projectKey,
    });
  } catch (error) {
    telemetry.fail(error);
    throw error;
  } finally {
    // A preview changes nothing, so it would only blur what onboarding runs reach.
    if (!dryRun) {
      const repository = await describeInitRun(projectRoot, interactive, session.auth);
      await telemetry.emit(ctx, repository);
    }
  }
}

interface OnboardSettings {
  projectRoot: string;
  folders: MonorepoRootOption[];
  explicitProjectKey?: string;
  interactive: boolean;
  dryRun: boolean;
  telemetry: InitTelemetryRecorder;
  /** Filled once signed in, so the telemetry of a failed run still carries the connection. */
  session: { auth?: ResolvedAuth };
}

async function onboard(
  options: InitOptions,
  ctx: CommandInvocationContext,
  {
    interactive,
    dryRun,
    telemetry,
    session,
    projectRoot,
    folders,
    explicitProjectKey,
  }: OnboardSettings,
): Promise<void> {
  const { console } = ctx;

  const intent = validateIntentOptions(options);
  if (dryRun) {
    console.info('DRY RUN: no changes will be made.');
  }

  const guide = new InitGuide({
    console,
    target: describeSetupTarget(projectRoot, folders),
    enabled: interactive && !dryRun,
    agentsSetUp: findInstalledIntegrationIds().length > 0,
  });
  const { outcome, auth } = await run(projectRoot, ctx, console, {
    guide,
    interactive,
    dryRun,
    intent,
    monorepo: options.monorepo === true,
    monorepoRoots: folders,
    pathGiven: (options.folders?.length ?? 0) > 0,
    dopSetting: options.dopSetting,
    explicitProjectKey,
    telemetry,
    session,
  });
  if (
    (outcome.kind === 'monorepo' && outcome.roots.length > 1) ||
    (outcome.kind === 'complete' && outcome.projectKeys.length > 1)
  ) {
    telemetry.markMonorepo();
  }
  if (outcome.kind === 'complete') {
    warnIgnoredIntent(intent, console);
  }
  if (outcome.kind === 'declined') {
    const declined = telemetry.stopAtDeclined();
    const project = telemetry.project(0);
    if (!declined && project?.initPath() === 'no_project') {
      project.stopAt('link', 'no_project_available');
      telemetry.stopAt('link', 'no_project_available');
    }
  }
  renderInitOutcome(outcome, auth, console, dryRun);
  // Several folders already answer the hint, and a rerun on a set-up repo should not repeat it.
  const hintAnswered = outcome.kind === 'monorepo' || outcome.kind === 'complete';
  if (
    !interactive &&
    !options.folders?.length &&
    !hintAnswered &&
    hasWorkspaceMarkers(projectRoot)
  ) {
    showWorkspaceHint(console);
  }
  if (auth) {
    const http = new SonarHttpClient(auth.serverUrl, auth.token);
    await generateCiPipeline(outcome, auth, http, console, dryRun);
  }
  if (dryRun) {
    console.info('Dry run: nothing was written. Run without --dry-run to apply.');
    return;
  }
  await offerIntegrateStep(ctx, auth, interactive, telemetry);
}

/** Without a session (the user declined to create an organization) there is nothing to integrate with. */
async function offerIntegrateStep(
  ctx: CommandInvocationContext,
  auth: ResolvedAuth | undefined,
  interactive: boolean,
  telemetry: InitTelemetryRecorder,
): Promise<void> {
  if (!interactive || !auth) {
    telemetry.record('integrate', 'skipped');
    return;
  }
  if (findInstalledIntegrationIds().length > 0) {
    telemetry.record('integrate', 'already_done');
    return;
  }
  telemetry.begin('integrate');
  telemetry.record('integrate', await offerIntegrate(ctx, auth));
}

interface RunSettings {
  guide: InitGuide;
  explicitProjectKey?: string;
  interactive: boolean;
  dryRun: boolean;
  intent: InitIntent | undefined;
  monorepo: boolean;
  monorepoRoots: readonly MonorepoRootOption[];
  dopSetting?: string;
  /** A folder argument fixed the directory, so there is no folder to choose. */
  pathGiven: boolean;
  telemetry: InitTelemetryRecorder;
  session: { auth?: ResolvedAuth };
}

interface RunResult {
  outcome: InitOutcome;
  auth?: ResolvedAuth;
}

async function assertExplicitProject(
  key: string | undefined,
  http: SonarHttpClient,
  organization: string | undefined,
): Promise<void> {
  if (key && !(await new ProjectsClient(http).findProject(key, organization).orThrow())) {
    throw new InvalidOptionError(`Project ${key} not found.`, MISSING_PROJECT_HINT);
  }
}

async function run(
  projectRoot: string,
  ctx: CommandInvocationContext,
  console: Console,
  settings: RunSettings,
): Promise<RunResult> {
  const { interactive, dryRun, intent, monorepo, monorepoRoots, telemetry } = settings;
  let auth: ResolvedAuth;
  try {
    auth = await resolveInitAuth(ctx, interactive, dryRun, settings.guide, telemetry);
  } catch (error) {
    if (error instanceof OrganizationCreationDeclined) {
      telemetry.stopAt('create_org', 'no_org');
      return { outcome: { kind: 'no-organization' } };
    }
    throw error;
  }
  validateDopSetting(settings.dopSetting, auth.connectionType);
  settings.session.auth = auth;
  const http = new SonarHttpClient(auth.serverUrl, auth.token);
  await assertExplicitProject(settings.explicitProjectKey, http, auth.orgKey);
  const deps: DetectDeps = {
    auth,
    http,
    console,
    interactive,
    dryRun,
    intent,
    dopSetting: settings.dopSetting,
    telemetry,
    chooseProject: interactive ? projectChooser(ctx, auth) : undefined,
    offerSeveralProjects: !settings.pathGiven,
  };
  settings.guide.projectHeader();
  telemetry.begin('detect');
  if (monorepo) {
    const roots = await monorepoRootsToOnboard(projectRoot, monorepoRoots, deps, interactive);
    const linkOnly = intent?.kind === 'link';
    const outcome = await runMonorepoRoots(projectRoot, deps, roots, linkOnly);
    return { outcome, auth };
  }
  // The folders are asked about only once the user agrees to link, so the steps do the asking.
  const pickingDeps: DetectDeps = askFolders(settings, intent)
    ? { ...deps, pickLinkFolder: true }
    : deps;
  const detected = await detectInitPath(projectRoot, pickingDeps);
  const outcome = await onboardDetected(
    detected,
    projectRoot,
    deps,
    telemetry,
    settings.pathGiven,
    pickingDeps,
  );
  return { outcome, auth };
}

/**
 * Onboards what detection found. `singleDeps` serve the single-project paths, which may still ask
 * which folder to link; the several-folder paths use `deps`. `monorepoRoot` is where roots resolve.
 */
async function onboardDetected(
  detected: InitPath,
  monorepoRoot: string,
  deps: DetectDeps,
  telemetry: InitTelemetryRecorder,
  pathGiven: boolean,
  singleDeps: DetectDeps = deps,
): Promise<InitOutcome> {
  if (detected.path === 'choose-folders') {
    const roots = await monorepoRootsToOnboard(monorepoRoot, [], deps, deps.interactive);
    // `newProjectChoice` keeps a single picked folder from offering several projects again.
    return runPickedFolders(monorepoRoot, { ...deps, newProjectChoice: true }, telemetry, roots);
  }
  if (detected.path === 'bound-several') {
    const assigned = await assignBoundOrBackOut(detected, deps, telemetry, pathGiven);
    if ('complete' in assigned) {
      const project = telemetry.detected(initPathIdOf(assigned.complete));
      return runDetectedPath(assigned.complete, deps, project);
    }
    // `--link` maps folders to existing projects only, as several folder arguments with `--link` do.
    return runMonorepoRoots(monorepoRoot, deps, assigned.roots, deps.intent?.kind === 'link');
  }
  const project = telemetry.detected(initPathIdOf(detected));
  if (detected.path === 'no-project' && !project.has('project_bind')) {
    project.record('project_bind', 'skipped');
  }
  return runDetectedPath(detected, singleDeps, project);
}

/**
 * Leaving the prompts of a directory the file already links reports what is linked, as a run that
 * never offered the missing projects would; anywhere else it ends the onboarding. Every other run
 * onboards, or fails onboarding, a monorepo.
 */
async function assignBoundOrBackOut(
  detected: Extract<InitPath, { path: 'bound-several' }>,
  deps: DetectDeps,
  telemetry: InitTelemetryRecorder,
  pathGiven: boolean,
): Promise<
  { roots: readonly MonorepoRootOption[] } | { complete: Extract<InitPath, { path: 'complete' }> }
> {
  try {
    const roots = await assignBoundProjects(
      detected,
      deps,
      pathGiven ? detected.projectRoot : undefined,
    );
    if (roots.length > 1) telemetry.markMonorepo();
    return { roots };
  } catch (error) {
    if (error instanceof OnboardingCancelledError && detected.complete) {
      return { complete: detected.complete };
    }
    telemetry.markMonorepo();
    throw error;
  }
}

async function runMonorepoRoots(
  projectRoot: string,
  deps: DetectDeps,
  roots: readonly MonorepoRootOption[],
  linkOnly: boolean,
): Promise<InitOutcome> {
  const outcome = await runMonorepo(projectRoot, deps, roots, linkOnly);
  if (outcome.kind === 'no-monorepo-roots') {
    deps.telemetry?.record('detect', 'failed');
    deps.telemetry?.stopAt('detect', 'unknown');
  }
  return outcome;
}

/** The paths that onboard the one directory `sonar init` points at. */
type SingleProjectPath = Exclude<InitPath, { path: 'bound-several' | 'choose-folders' }>;

function initPathIdOf(detected: SingleProjectPath): InitPathId {
  switch (detected.path) {
    case 'complete':
      return 'already_done';
    case 'link-existing':
      return 'link_existing';
    case 'bound-new':
      return 'bound_new';
    case 'no-project':
      return 'no_project';
  }
}

/** The project prompts of `sonar link`, with leaving them ending the onboarding. */
function projectChooser(
  ctx: CommandInvocationContext,
  auth: ResolvedAuth,
): NonNullable<DetectDeps['chooseProject']> {
  const authenticated = ctx.withAuth(auth);
  return async (projectRoot, items) => {
    try {
      return await chooseProjectKey(projectRoot, true, items, authenticated);
    } catch (error) {
      throw error instanceof ProjectSelectionCancelledError
        ? new OnboardingCancelledError()
        : error;
    }
  };
}

/**
 * An explicit request to set up several projects opens the folder picker. Nothing is
 * pre-ticked: `runMonorepo` reports the roots `.sonar-config.json` maps that the user leaves unticked.
 */
async function monorepoRootsToOnboard(
  projectRoot: string,
  named: readonly MonorepoRootOption[],
  deps: DetectDeps,
  interactive: boolean,
): Promise<readonly MonorepoRootOption[]> {
  if (named.length > 0 || !interactive) {
    return named;
  }
  try {
    return await pickMonorepoRoots(projectRoot, {}, deps);
  } catch (error) {
    throw error instanceof FolderSelectionCancelledError ? new OnboardingCancelledError() : error;
  }
}

/** Interactive, and neither a folder argument nor a project key already says which folder to link. */
function askFolders(
  { interactive, pathGiven }: RunSettings,
  intent: InitIntent | undefined,
): boolean {
  const keyGiven = intent?.kind === 'link' && intent.projectKey !== undefined;
  return interactive && !pathGiven && !keyGiven;
}

/** `bound-new` hands back `no-project` only when the user declined the DevOps platform authorization. */
async function runDetectedPath(
  detected: SingleProjectPath,
  deps: DetectDeps,
  project: ProjectInitRecorder,
): Promise<InitOutcome> {
  switch (detected.path) {
    case 'bound-new':
      return fallBack(await runBoundNew(detected, deps), deps, project);
    case 'link-existing': {
      project.begin('link');
      const result = await runLinkExisting(detected, deps);
      recordLinkResult(result, project);
      return result;
    }
    case 'no-project':
      return noProject(detected, deps, project);
    case 'complete': {
      const outcome = await checkCompleteLinks(detected, deps);
      project.record('link', 'already_done');
      const [projectKey] = outcome.projectKeys;
      if (projectKey) {
        project.setProjectKey(projectKey);
      }
      return outcome;
    }
  }
}

function recordLinkResult(result: InitOutcome, project: ProjectInitRecorder): void {
  if (result.kind === 'declined') {
    project.record('link', 'declined');
  } else if (result.kind === 'linked') {
    project.record('link', 'success');
    project.setProjectKey(result.projectKey);
  }
}

/** Resolve an existing project without attempting creation. */
async function noProject(
  path: NoProjectPath,
  deps: DetectDeps,
  project: ProjectInitRecorder,
): Promise<InitOutcome> {
  project.setPath('no_project');
  project.begin('link');
  const { outcome, offeredLink } = await runNoProject(path, deps);
  if (outcome.kind === 'linked') {
    // The generated key named a project, and the user linked it.
    project.setPath('link_existing');
    project.record('link', 'success');
    project.setProjectKey(outcome.projectKey);
  } else if (outcome.kind === 'declined') {
    if (offeredLink) {
      // The generated key named a project, and the user turned the link down.
      project.setPath('link_existing');
      project.record('link', 'declined');
    } else {
      project.record('link', 'skipped');
    }
  }
  return outcome;
}

/** The file says the directory is set up; the remote may disagree, which is reported but never repaired. */
async function checkCompleteLinks(
  { projectRoot, projects, unassignedKeys }: Extract<InitPath, { path: 'complete' }>,
  deps: DetectDeps,
): Promise<Extract<InitOutcome, { kind: 'complete' }>> {
  const issues = await findLinkedProjectIssues(
    projects.map((project) => ({
      projectKey: project.projectKey,
      path: relativeProjectPath(projectRoot, project.projectRoot),
    })),
    deps,
  );
  const unavailable = new Set(issues.filter(isUnavailable).map(({ projectKey }) => projectKey));
  const projectKeys = projects
    .map(({ projectKey }) => projectKey)
    .filter((projectKey) => !unavailable.has(projectKey));
  return { kind: 'complete', projectKeys, issues, ...(unassignedKeys && { unassignedKeys }) };
}

function fallBack(
  result: InitOutcome | NoProjectPath,
  deps: DetectDeps,
  project: ProjectInitRecorder,
): InitOutcome | Promise<InitOutcome> {
  return 'kind' in result ? result : noProject(result, deps, project);
}

async function runPickedFolders(
  projectRoot: string,
  deps: DetectDeps,
  telemetry: InitTelemetryRecorder,
  roots: readonly MonorepoRootOption[],
): Promise<InitOutcome> {
  if (roots.length !== 1) {
    if (roots.length > 1) telemetry.markMonorepo();
    return runMonorepoRoots(projectRoot, deps, roots, deps.intent?.kind === 'link');
  }
  // One ticked folder is the usual single-project run for that folder.
  const { targetDir } = await resolveProjectTarget(projectRoot);
  const detected = await detectInitPath(resolve(targetDir, roots[0].path), deps);
  return onboardDetected(detected, targetDir, deps, telemetry, true);
}
