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

import { join } from 'node:path';

import { InvalidOptionError } from '@/core/commands/command-error.ts';
import { SHARED_PROJECT_CONFIG_FILE_NAME } from '@/core/config-constants.ts';
import { findGitRoot, getGitRemote } from '@/core/host/git/discover.ts';
import { pathComparisonKey } from '@/core/io/fs-utils.ts';
import { relativeProjectPath, resolveProjectTarget } from '@/core/project-discovery/link-target.ts';
import type { CompleteProjectMapping } from '@/core/project-discovery/project-discovery-result.ts';
import { discoverProjects } from '@/core/project-discovery/project-info.ts';
import {
  type ConfigItem,
  resolveContainedPath,
  sharedProjectConfigFile,
  sharedProjectConfigRepository,
  throwOnInvalidConfig,
} from '@/core/project-discovery/shared-project-config.ts';
import { stripGitRemoteUrlUserinfo } from '@/core/server/git-remote-url.ts';
import { ProjectsClient } from '@/core/server/projects.ts';
import type { Console } from '@/core/ui/console.ts';

import type { InitOutcome, MonorepoRootResult } from '../init-outcome.ts';
import { generateProjectProposal } from '../key-proposal.ts';
import { MISSING_PROJECT_HINT, type MonorepoRootOption } from '../options.ts';
import { remoteRepositorySlug } from '../remote-host.ts';
import { classifyInitFailure } from '../telemetry/failure-reason.ts';
import type { InitFailureReason, InitPathId } from '../telemetry/init-telemetry.ts';
import type { ProjectInitRecorder } from '../telemetry/init-telemetry-recorder.ts';
import type { DetectDeps } from './detect.ts';
import { runLinkExisting } from './link-existing.ts';
import {
  describeFailure,
  findLinkedProjectIssues,
  isRunFatal,
  type LinkedProjectIssue,
  type LinkedProjectProblem,
  reportLinkedProjectIssues,
} from './linked-projects.ts';
import { linkCommand, writeMapping } from './mapping.ts';
import { type BindableRoot, bindNewRoots, noProjectForRoot } from './monorepo-bind.ts';

/** Where a mapped root stands against the active connection, before anything runs for it. */
type RootStatus =
  /** The directory is linked in `.sonar-config.json` and the remote has the project: nothing to do. */
  | { kind: 'configured' }
  /** The file links the directory, but the remote cannot confirm the project. Never created. */
  | { kind: 'unavailable'; problem: LinkedProjectProblem }
  /** A folder argument names a key whose project exists in the active organization, but the file does not map it. */
  | { kind: 'existing' }
  /** No project has the mapped key yet. */
  | { kind: 'new' }
  | { kind: 'other-org' }
  /** A folder argument names a key, but the file already maps that directory to another project. */
  | { kind: 'conflict'; recordedKey: string }
  /** The lookup failed for this root only. */
  | { kind: 'unchecked'; reason: string; failure: InitFailureReason };

type OnboardableStatus = Exclude<
  RootStatus,
  { kind: 'configured' | 'unavailable' | 'unchecked' | 'conflict' }
>;

interface MonorepoRoot {
  mapping: CompleteProjectMapping;
  /** Relative to the repository root, for display and the summary. */
  path: string;
  status: RootStatus;
  /** The git remote the keys were generated from, so a created project is named from the same input. */
  remote?: string;
  /** The key was guessed, not named by the user, so an existing project under it needs their say. */
  generated?: boolean;
  /** The user typed `<folder>=<key>`: that project must already exist, it is never created. */
  userKeyed?: boolean;
}

async function classifyRoot(
  mapping: CompleteProjectMapping,
  { auth, http }: DetectDeps,
): Promise<RootStatus> {
  const lookup = await new ProjectsClient(http)
    .lookupProject(mapping.projectKey, auth.orgKey)
    .orThrow();
  switch (lookup.kind) {
    case 'missing':
      return { kind: 'new' };
    case 'other-org':
      return { kind: 'other-org' };
    case 'in-org':
      return { kind: 'existing' };
  }
}

/** A root the file links is only checked, never created: a project the remote lacks is reported. */
async function classifyLinkedRoot(
  mapping: CompleteProjectMapping,
  path: string,
  deps: DetectDeps,
): Promise<RootStatus> {
  const issue = (
    await findLinkedProjectIssues([{ projectKey: mapping.projectKey, path }], deps)
  ).at(0);
  return issue === undefined
    ? { kind: 'configured' }
    : { kind: 'unavailable', problem: issue.problem };
}

/**
 * A folder mapping carries the active connection, so the file, not the mapping, tells whether the
 * directory is already linked. A directory the file links to this key is checked like any other
 * linked root, so naming it again never creates its project.
 */
async function classifyExplicitRoot(
  mapping: CompleteProjectMapping,
  repositoryRoot: string,
  path: string,
  deps: DetectDeps,
  relinked: boolean,
): Promise<RootStatus> {
  const recorded = (await sharedProjectConfigRepository.load(repositoryRoot)).find(
    ({ projectRoot }) => projectRoot === mapping.projectRoot,
  );
  // A relink was asked for at the prompt, so the recorded key is replaced, not a conflict.
  if (recorded === undefined || relinked) {
    return classifyRoot(mapping, deps);
  }
  return recorded.projectKey === mapping.projectKey
    ? classifyLinkedRoot(mapping, path, deps)
    : { kind: 'conflict', recordedKey: recorded.projectKey };
}

/** Roots read from the file are checked on the remote; roots named with folder arguments may also be created or mapped. */
async function inspectRoot(
  mapping: CompleteProjectMapping,
  repositoryRoot: string,
  deps: DetectDeps,
  explicit: boolean,
  relinked: ReadonlySet<string>,
): Promise<MonorepoRoot> {
  const path = relativeProjectPath(repositoryRoot, mapping.projectRoot);
  if (!explicit) {
    return { mapping, path, status: await classifyLinkedRoot(mapping, path, deps) };
  }
  try {
    return {
      mapping,
      path,
      status: await classifyExplicitRoot(
        mapping,
        repositoryRoot,
        path,
        deps,
        relinked.has(mapping.projectRoot),
      ),
    };
  } catch (error) {
    if (isRunFatal(error)) {
      throw error;
    }
    return {
      mapping,
      path,
      status: {
        kind: 'unchecked',
        reason: describeFailure(error),
        failure: classifyInitFailure(error),
      },
    };
  }
}

async function mapExistingRoot(
  { mapping, path }: MonorepoRoot,
  { auth, console, dryRun }: DetectDeps,
): Promise<MonorepoRootResult> {
  if (dryRun) {
    return { path, kind: 'would-link', projectKey: mapping.projectKey };
  }
  await writeMapping(auth, mapping.projectKey, mapping.projectRoot, console, 'found', true);
  console.success(`Mapped ${path} to project '${mapping.projectKey}'.`);
  return { path, kind: 'linked', projectKey: mapping.projectKey };
}

/** Binding needs a remote supported by `remoteRepositorySlug`. */
function canBind({ remote }: MonorepoRoot): boolean {
  return !!remote && remoteRepositorySlug(remote) !== null;
}

/**
 * The key generated for a root names an existing project: it is offered for linking, as for one
 * directory, without `--bind`, which refuses to touch a project that already exists.
 */
async function offerGeneratedProject(
  { mapping, path, remote }: MonorepoRoot,
  deps: DetectDeps,
): Promise<MonorepoRootResult> {
  const outcome = await runLinkExisting(
    {
      path: 'link-existing',
      projectRoot: mapping.projectRoot,
      remote,
      projectKey: mapping.projectKey,
    },
    { ...deps, intent: undefined },
  );
  if (outcome.kind === 'linked') {
    return { path, kind: 'linked', projectKey: outcome.projectKey };
  }
  if (outcome.kind === 'dry-run') {
    return { path, kind: 'would-link', projectKey: mapping.projectKey };
  }
  if (deps.intent?.kind === 'bind') {
    return {
      path,
      kind: 'failed',
      reason: `Project '${mapping.projectKey}' already exists and was not linked. Name it with sonar init ${path}=<project key> to map it.`,
    };
  }
  // The project exists, which `--bind` refuses to touch.
  return noProjectForRoot(path, false, 'cancelled');
}

function onboardSelectedRoot(
  root: MonorepoRoot,
  status: OnboardableStatus,
  deps: DetectDeps,
  linkOnly: boolean,
): Promise<MonorepoRootResult> {
  switch (status.kind) {
    case 'existing':
      // A key the user named is consent to map it; one the CLI guessed is asked about, as for a single project.
      if (!root.generated || linkOnly) {
        return mapExistingRoot(root, deps);
      }
      // `--bind` refuses to touch an existing project, and without a terminal it cannot be asked.
      return deps.interactive || deps.intent?.kind !== 'bind'
        ? offerGeneratedProject(root, deps)
        : Promise.resolve({
            path: root.path,
            kind: 'failed',
            reason: `Project '${root.mapping.projectKey}' already exists, and nothing says whether ${root.path} belongs to it. Name it with sonar init ${root.path}=<project key> to map it.`,
          });
    case 'new':
      if (root.userKeyed) {
        return Promise.resolve({
          path: root.path,
          kind: 'failed',
          reason: `Project ${root.mapping.projectKey} not found. ${MISSING_PROJECT_HINT}`,
          failure: 'no_project_available',
        });
      }
      return linkOnly
        ? Promise.resolve({
            path: root.path,
            kind: 'failed',
            reason: `Project '${root.mapping.projectKey}' does not exist in ${deps.auth.orgKey ?? 'the active organization'}, and --link never creates one.`,
            failure: 'no_project_available',
          })
        : Promise.resolve(noProjectForRoot(root.path, canBind(root)));
    case 'other-org': {
      const active = deps.auth.orgKey ?? 'the active one';
      return Promise.resolve({
        path: root.path,
        kind: 'failed',
        reason: `Project '${root.mapping.projectKey}' belongs to another organization than ${active}, or is not accessible with this token.`,
      });
    }
  }
}

async function onboardRoot(
  root: MonorepoRoot,
  deps: DetectDeps,
  linkOnly: boolean,
  bound: ReadonlyMap<string, MonorepoRootResult>,
): Promise<MonorepoRootResult> {
  const { path, mapping, status } = root;
  const batched = bound.get(path);
  if (batched) {
    return batched;
  }
  if (status.kind === 'configured') {
    return {
      path,
      kind: 'configured',
      projectKey: mapping.projectKey,
      serverUrl: mapping.serverUrl,
    };
  }
  if (status.kind === 'unavailable') {
    return { path, kind: 'unavailable', projectKey: mapping.projectKey, problem: status.problem };
  }
  if (status.kind === 'unchecked') {
    return { path, kind: 'failed', reason: status.reason, failure: status.failure };
  }
  if (status.kind === 'conflict') {
    return {
      path,
      kind: 'conflict',
      projectKey: mapping.projectKey,
      recordedKey: status.recordedKey,
    };
  }
  deps.console.print(`${deps.dryRun ? 'Previewing' : 'Onboarding'} ${path}`);
  try {
    return await onboardSelectedRoot(root, status, deps, linkOnly);
  } catch (error) {
    if (isRunFatal(error)) {
      throw error;
    }
    return {
      path,
      kind: 'failed',
      reason: describeFailure(error),
      failure: classifyInitFailure(error),
    };
  }
}

/**
 * Reports the project roots that `.sonar-config.json` maps as configured, and onboards the ones named
 * with folder arguments, each on its own path. The mapped roots that were not named are reported too, so a
 * run always shows every root the file maps. A root's mapping is merged into the file as soon as that root
 * completes, so what finished stays in place when a later root fails or the run stops, and a rerun
 * skips it. The roots run one after the other because each may prompt.
 */
export async function runMonorepo(
  projectRoot: string,
  deps: DetectDeps,
  explicitRoots: readonly MonorepoRootOption[] = [],
  linkOnly = false,
): Promise<InitOutcome> {
  const { console } = deps;
  const named =
    explicitRoots.length > 0
      ? await mapExplicitRoots(projectRoot, explicitRoots, deps, linkOnly)
      : undefined;
  // Read after the named roots are mapped, so the file's roots include them.
  const mapped = await discoverMappedRoots(projectRoot, deps);
  const { repositoryRoot, generatedKeys, relinked, remote, generatedRoots, userKeyedRoots } =
    named ?? mapped;
  const configDir = named?.configDir ?? mapped.configDir;
  const namedRoots = new Set(
    (named?.mappings ?? []).map(({ projectRoot: root }) => pathComparisonKey(root)),
  );
  const mappings = [
    ...(named?.mappings ?? []),
    ...mapped.mappings.filter(({ projectRoot: root }) => !namedRoots.has(pathComparisonKey(root))),
  ];
  if (mappings.length === 0) {
    return { kind: 'no-monorepo-roots' };
  }

  warnOnNestedConfig(configDir, repositoryRoot, console);
  generatedKeys?.forEach(({ path, projectKey }) => {
    console.print(`Generated project key for ${path}: ${projectKey}`);
  });
  const roots = await console.withSpinner('Checking the mapped project roots', () =>
    Promise.all(
      mappings.map(async (mapping) => {
        const isNamed = namedRoots.has(pathComparisonKey(mapping.projectRoot));
        return {
          ...(await inspectRoot(mapping, repositoryRoot, deps, isNamed, relinked ?? new Set())),
          remote: isNamed ? remote : undefined,
          generated: generatedRoots?.has(pathComparisonKey(mapping.projectRoot)) ?? false,
          userKeyed: userKeyedRoots?.has(pathComparisonKey(mapping.projectRoot)) ?? false,
        };
      }),
    ),
  );
  reportRootProblems(roots, deps);
  deps.telemetry?.record('detect', 'success');
  deps.telemetry?.setProjects(
    roots.map(({ status }) => initPathOf(status)),
    roots.map(({ path }) => path),
  );
  // `--link` never creates a project, and binding is a way of creating one.
  const bound = linkOnly ? new Map() : await bindNewRootsTogether(roots, repositoryRoot, deps);
  return { kind: 'monorepo', roots: await onboardInOrder(roots, deps, linkOnly, bound) };
}

/**
 * The roots that need a new project are bound to the repository in one call, asked once, before
 * any root runs. A root left out of it (the user declined, or the repository cannot be bound) fails
 * afterwards with how to map an existing project instead.
 */
async function bindNewRootsTogether(
  roots: readonly MonorepoRoot[],
  repositoryRoot: string,
  deps: DetectDeps,
): Promise<Map<string, MonorepoRootResult>> {
  const newRoots = roots.filter(({ status, userKeyed }) => status.kind === 'new' && !userKeyed);
  if (newRoots.length === 0) {
    return new Map();
  }
  const { gitRoot, isGit } = findGitRoot(repositoryRoot);
  const rawRemote = isGit ? await getGitRemote(gitRoot) : '';
  const remote = rawRemote ? stripGitRemoteUrlUserinfo(rawRemote) : undefined;
  const bindable = newRoots.map(({ path, mapping }): BindableRoot => ({
    path,
    projectRoot: mapping.projectRoot,
    projectKey: mapping.projectKey,
    projectName: generateProjectProposal(mapping.projectRoot, remote, deps.auth.orgKey).projectName,
  }));
  const results = (await bindNewRoots(bindable, remote, deps)) ?? [];
  return new Map(results.map((result) => [result.path, result]));
}

/** Said before any root is onboarded, while the user can still stop: these roots are left as they are. */
function reportRootProblems(roots: readonly MonorepoRoot[], { auth, console }: DetectDeps): void {
  const issues: LinkedProjectIssue[] = [];
  for (const { path, mapping, status } of roots) {
    if (status.kind === 'conflict') {
      console.warn(
        `${path} is already mapped to '${status.recordedKey}' in ${SHARED_PROJECT_CONFIG_FILE_NAME}, not '${mapping.projectKey}', so it was left as it is. Remap it with '${linkCommand(mapping.projectKey, path, undefined, true)}'.`,
      );
    } else if (status.kind === 'unavailable') {
      issues.push({ projectKey: mapping.projectKey, path, problem: status.problem });
    }
  }
  reportLinkedProjectIssues(issues, auth, console);
}

interface GeneratedKey {
  path: string;
  projectKey: string;
}

interface MappedRoots {
  mappings: CompleteProjectMapping[];
  repositoryRoot: string;
  /** Where the roots were read from, when that is not the repository root. */
  configDir?: string;
  /** Roots named without a key, with the one generated for each. */
  generatedKeys?: GeneratedKey[];
  /** Credential-free git remote of the repository; only read for named folders. */
  remote?: string;
  /** Roots whose key was generated, by `pathComparisonKey`. */
  generatedRoots?: Set<string>;
  /** Roots whose key the user typed, by `pathComparisonKey`. */
  userKeyedRoots?: Set<string>;
  /** Roots the user pointed at another project than the one recorded, at the project prompt. */
  relinked?: Set<string>;
}

async function discoverMappedRoots(projectRoot: string, deps: DetectDeps): Promise<MappedRoots> {
  const { auth, console } = deps;
  const discovered = await discoverProjects(projectRoot, {
    auth,
    console,
    silent: true,
    useKnownMappings: false,
    useGitRemoteBinding: false,
  });
  return {
    mappings: discovered.fromSharedConfig ? discovered.projects : [],
    repositoryRoot: discovered.repoRoot ?? projectRoot,
    configDir: discovered.configDir,
  };
}

/**
 * The key of a root named without one: the one `.sonar-config.json` already records for the
 * directory, else the one `init` generates for it, which clones of the repository agree on.
 */
function keyForUnkeyedRoot(
  root: string,
  recorded: readonly CompleteProjectMapping[],
  remote: string | undefined,
  auth: DetectDeps['auth'],
): { projectKey: string; generated: boolean } {
  const known = recorded.find(({ projectRoot }) => projectRoot === root);
  return known
    ? { projectKey: known.projectKey, generated: false }
    : {
        projectKey: generateProjectProposal(root, remote, auth.orgKey).projectKey,
        generated: true,
      };
}

/**
 * Exactly 'sonar link --monorepo': a linked root is offered a relink, the others a detected
 * project or a search. One root's prompts finish before the next root's start. A root the user
 * keeps as it is stays out of the result.
 */
function pickProjects(
  roots: readonly { path: string; resolved: string }[],
  { chooseProject, console }: Pick<DetectDeps, 'chooseProject' | 'console'>,
  items: readonly ConfigItem[],
): Promise<Map<string, string>> {
  return roots.reduce(async (previous, { path, resolved }) => {
    const picked = await previous;
    console.info(`Choosing the project for ${path}`);
    const projectKey = await chooseProject?.(resolved, items);
    if (projectKey) {
      picked.set(resolved, projectKey);
    }
    return picked;
  }, Promise.resolve(new Map<string, string>()));
}

/** Turns folder arguments into mappings on the active connection, before any root is touched. */
async function mapExplicitRoots(
  projectRoot: string,
  explicitRoots: readonly MonorepoRootOption[],
  deps: DetectDeps,
  linkOnly: boolean,
): Promise<MappedRoots> {
  const { auth } = deps;
  const { targetDir } = await resolveProjectTarget(projectRoot);
  const needsKey = explicitRoots.some(({ projectKey }) => projectKey === undefined);
  const recorded = needsKey ? await sharedProjectConfigRepository.load(targetDir) : [];
  const { gitRoot, isGit } = findGitRoot(targetDir);
  const rawRemote = isGit ? await getGitRemote(gitRoot) : '';
  const remote = rawRemote ? stripGitRemoteUrlUserinfo(rawRemote) : undefined;

  const roots = explicitRoots.map((root) => {
    const resolved = resolveContainedPath(targetDir, root.path);
    if (resolved === null) {
      throw new InvalidOptionError(
        `Folder '${root.path}' must point to an existing directory inside ${targetDir}.`,
      );
    }
    return { ...root, resolved };
  });
  const picked =
    linkOnly && deps.chooseProject
      ? await pickProjects(
          roots.filter(({ projectKey }) => projectKey === undefined),
          deps,
          await sharedProjectConfigFile.readItems(targetDir, throwOnInvalidConfig),
        )
      : new Map<string, string>();

  const generatedKeys: GeneratedKey[] = [];
  const generatedRoots = new Set<string>();
  const userKeyedRoots = new Set<string>();
  const mappings = roots.map(({ path, projectKey, resolved }) => {
    const named = projectKey ?? picked.get(resolved);
    const key =
      named === undefined
        ? keyForUnkeyedRoot(resolved, recorded, remote, auth)
        : { projectKey: named, generated: false };
    // Scripts get no say in a guessed key, so link-only wants it named.
    if (linkOnly && key.generated && !deps.interactive) {
      throw new InvalidOptionError(
        `--link needs an existing project for ${path}, but no key is recorded for it.`,
        `Name it with sonar init ${path}=<project key>.`,
      );
    }
    if (projectKey !== undefined) {
      userKeyedRoots.add(pathComparisonKey(resolved));
    }
    if (key.generated) {
      generatedKeys.push({ path, projectKey: key.projectKey });
      generatedRoots.add(pathComparisonKey(resolved));
    }
    return {
      projectRoot: resolved,
      projectKey: key.projectKey,
      serverUrl: auth.serverUrl,
      organization: auth.orgKey,
    };
  });
  // A key picked at the prompt that differs from the recorded one is a relink, not a conflict.
  const relinked = new Set(
    [...picked]
      .filter(
        ([root, key]) => recorded.find(({ projectRoot: r }) => r === root)?.projectKey !== key,
      )
      .map(([root]) => root),
  );
  const repeated = mappings.find(
    ({ projectKey }, index) =>
      mappings.findIndex((other) => other.projectKey === projectKey) !== index,
  );
  if (repeated) {
    throw new InvalidOptionError(
      `sonar init resolves more than one directory to project '${repeated.projectKey}'.`,
      'Name a different key for one of them with sonar init <path>=<project key>.',
    );
  }
  return {
    mappings,
    repositoryRoot: targetDir,
    generatedKeys,
    remote,
    relinked,
    generatedRoots,
    userKeyedRoots,
  };
}

/** Mappings are always saved at the repository root, so a nested or main-worktree file stays as it is. */
function warnOnNestedConfig(
  configDir: string | undefined,
  repositoryRoot: string,
  console: Console,
): void {
  if (
    configDir === undefined ||
    pathComparisonKey(configDir) === pathComparisonKey(repositoryRoot)
  ) {
    return;
  }
  console.warn(
    `The project roots come from ${join(configDir, SHARED_PROJECT_CONFIG_FILE_NAME)}, but their mappings will be saved to the ${SHARED_PROJECT_CONFIG_FILE_NAME} at the repository root (${repositoryRoot}).`,
  );
}

/** One root finishes, prompts included, before the next starts. */
async function onboardInOrder(
  roots: readonly MonorepoRoot[],
  deps: DetectDeps,
  linkOnly: boolean,
  bound: ReadonlyMap<string, MonorepoRootResult>,
): Promise<MonorepoRootResult[]> {
  const { telemetry } = deps;
  const results = await roots.reduce<Promise<MonorepoRootResult[]>>(async (previous, root) => {
    const done = await previous;
    const project = telemetry?.projectLabelled(root.path);
    telemetry?.setActiveProject(project);
    const createsProject = root.status.kind === 'new' && attemptedBinding(bound.get(root.path));
    if (createsProject) {
      project?.setPath('bound_new');
    }
    project?.begin(createsProject ? 'create_project' : 'link');
    const result = await onboardRoot(root, deps, linkOnly, bound);
    if (project) {
      recordRootResult(project, result);
    }
    done.push(result);
    return done;
  }, Promise.resolve([]));
  telemetry?.setActiveProject(undefined);
  return results;
}

/** A root that the batch left without a project (no binding was possible) never tried to create one. */
function attemptedBinding(result: MonorepoRootResult | undefined): boolean {
  return (
    result !== undefined && !(result.kind === 'failed' && result.failure === 'no_project_available')
  );
}

/** The path a root is expected to take, before it runs; `recordRootResult` settles it. */
function initPathOf(status: RootStatus): InitPathId {
  switch (status.kind) {
    case 'configured':
    case 'unavailable':
    case 'conflict':
      return 'already_done';
    case 'existing':
    case 'other-org':
      return 'link_existing';
    case 'new':
    case 'unchecked':
      return 'no_project';
  }
}

function recordRootResult(project: ProjectInitRecorder, result: MonorepoRootResult): void {
  const step = project.inProgress() ?? 'link';
  switch (result.kind) {
    case 'configured':
      project.record('link', 'already_done');
      project.setProjectKey(result.projectKey);
      return;
    case 'linked':
      if (step === 'create_project') {
        project.record('create_project', 'skipped');
      }
      project.setPath('link_existing');
      project.record('link', 'success');
      project.setProjectKey(result.projectKey);
      return;
    case 'bound':
      project.setPath('bound_new');
      project.record('create_project', 'success');
      project.setProjectKey(result.projectKey);
      return;
    case 'unavailable':
    case 'conflict':
      project.record('link', 'failed');
      project.stopAt('link', 'unknown');
      return;
    case 'skipped':
      project.record(step, 'declined');
      return;
    case 'failed':
      project.record(step, 'failed');
      project.stopAt(step, result.failure ?? 'unknown');
      return;
    case 'would-link':
    case 'would-bind':
      // Dry runs report no init events.
      return;
  }
}
