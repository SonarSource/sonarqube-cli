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
import {
  authMatchesRecordedConnection,
  authMatchesRecordedServer,
} from '@/core/auth/recorded-connection.ts';
import { CommandFailedError, InvalidOptionError } from '@/core/commands/command-error.ts';
import { findGitRoot, getGitRemote } from '@/core/host/git/discover.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';
import logger from '@/core/observability/logger.ts';
import type { CompleteProjectMapping } from '@/core/project-discovery/project-discovery-result.ts';
import { discoverProjects } from '@/core/project-discovery/project-info.ts';
import type { ConfigItem } from '@/core/project-discovery/shared-project-config.ts';
import { stripGitRemoteUrlUserinfo } from '@/core/server/git-remote-url.ts';
import type { SonarHttpClient } from '@/core/server/http-client.ts';
import { type GitRemoteBinding, ProjectBindingsClient } from '@/core/server/project-bindings.ts';
import type { Console } from '@/core/ui/console.ts';

import { requireAnswer } from '../answer.ts';
import type { InitPath, NoProjectPath } from '../init-outcome.ts';
import type { InitIntent } from '../options.ts';
import { remoteRepositorySlug } from '../remote-host.ts';
import type { InitTelemetryRecorder } from '../telemetry/init-telemetry-recorder.ts';
import { resolveBindingOrganization } from './binding-organization.ts';
import { findProjectUnderGeneratedKey } from './no-project.ts';

export interface DetectDeps {
  auth: ResolvedAuth;
  /** Bound to `auth`'s server and token. */
  http: SonarHttpClient;
  console: Console;
  interactive: boolean;
  /** `--dry-run`: every step stops before its first write and reports what it would do. */
  dryRun?: boolean;
  dopSetting?: string;
  /** The path the caller consented to with `--link` or `--bind`. */
  intent?: InitIntent;
  /**
   * `--monorepo --link`: picks the existing project for a root named without a key, as
   * `sonar link --monorepo` does. Resolves to `null` when the root keeps its link.
   */
  chooseProject?: (projectRoot: string, items: readonly ConfigItem[]) => Promise<string | null>;
  /** Set only while the user may still be asked which single folder to link. */
  pickLinkFolder?: boolean;
  telemetry?: InitTelemetryRecorder;
}

export function resolveProjectRoot(pathOption: string): string {
  const root = resolve(process.cwd(), pathOption);
  let isDirectory = false;
  try {
    isDirectory = statSync(root).isDirectory();
  } catch {
    // reported below, same as a path that is not a directory
  }
  if (!isDirectory) {
    throw new CommandFailedError(`--path "${pathOption}" is not an existing directory.`, {
      remediationHint: 'Pass a directory inside your repository, for example --path .',
    });
  }
  return canonicalizePath(root);
}

// A committed config is untrusted and the name ends up in a command the user is told to run.
const ORGANIZATION_KEY = /^[A-Za-z0-9_.-]+$/;

/** Organization that a mapping on the same server records, when it differs from the active one. */
function recordedOtherOrganization(
  mappings: CompleteProjectMapping[],
  auth: ResolvedAuth,
): string | undefined {
  return mappings.find(
    (mapping) =>
      authMatchesRecordedServer(auth, mapping.serverUrl) &&
      mapping.organization !== undefined &&
      ORGANIZATION_KEY.test(mapping.organization) &&
      mapping.organization !== auth.orgKey,
  )?.organization;
}

/** Inspects the directory and its git remote, then picks the onboarding path without running it. */
export async function detectInitPath(projectRoot: string, deps: DetectDeps): Promise<InitPath> {
  const { auth } = deps;
  const { gitRoot, isGit } = findGitRoot(projectRoot);

  // Local config and known mappings prove no server project exists, so only `.sonar-config.json` counts.
  const discovered = await discoverProjects(projectRoot, {
    auth,
    console: deps.console,
    silent: true,
    useKnownMappings: false,
    useGitRemoteBinding: false,
  });
  const onPath = discovered.fromSharedConfig ? discovered.scope(projectRoot) : [];
  const connected = onPath.filter((mapping) => authMatchesRecordedConnection(auth, mapping));
  const enclosing = connected.filter((mapping) => mapping.contains);
  // A lone project below the root leaves the rest of it unlinked, but several of them are a monorepo.
  const linked = enclosing.length > 0 || connected.length < 2 ? enclosing : connected;
  const mapped = connected.map(({ projectKey, projectRoot: root }) => ({
    projectKey,
    projectRoot: root,
  }));

  const rawRemote = isGit ? await getGitRemote(gitRoot) : '';
  const remote = rawRemote ? stripGitRemoteUrlUserinfo(rawRemote) : undefined;
  const { intent } = deps;
  if (linked.length > 0) {
    const complete: InitPath = {
      path: 'complete',
      projectRoot,
      projects: linked.map(({ projectKey, projectRoot: root }) => ({
        projectKey,
        projectRoot: root,
      })),
    };
    // A flag names what to do, and a directory inside a linked project is that project alone, so
    // only a plain run over the monorepo looks for bound projects the file lacks.
    return remote && !intent && enclosing.length === 0
      ? completeOrMissing(complete, remote, mapped, deps)
      : complete;
  }
  if (intent?.kind === 'link' && intent.projectKey) {
    return {
      path: 'link-existing',
      projectRoot,
      remote,
      projectKey: intent.projectKey,
      requested: true,
    };
  }
  if (!remote) {
    if (intent?.kind === 'bind') {
      throw bindingUnavailable('this directory has no git remote.');
    }
    return { path: 'no-project', projectRoot };
  }

  // Only the server binding proves the project exists; a key in local config may name none.
  const binding = await lookupRemoteBinding(deps, remote);
  return pathForBinding(binding, { projectRoot, remote, mapped, onPath }, deps);
}

/** The onboarding path for what the server binds the git remote to. */
function pathForBinding(
  binding: GitRemoteBinding,
  {
    projectRoot,
    remote,
    mapped,
    onPath,
  }: {
    projectRoot: string;
    remote: string;
    mapped: readonly { projectKey: string; projectRoot: string }[];
    onPath: CompleteProjectMapping[];
  },
  deps: DetectDeps,
): Promise<InitPath> | InitPath {
  switch (binding.kind) {
    case 'in-org':
      return {
        path: 'link-existing',
        projectRoot,
        remote,
        projectKey: binding.projectKey,
      };
    case 'several':
      // `--bind` asks for one more project bound to the repository, which a monorepo may well want.
      if (deps.intent?.kind === 'bind') {
        break;
      }
      return {
        path: 'bound-several',
        projectRoot,
        remote,
        projectKeys: binding.projectKeys,
        linked: mapped,
      };
    case 'other-org':
      throw otherOrganizationError(deps.auth, recordedOtherOrganization(onPath, deps.auth));
    case 'unknown':
      noteBindingCheckSkipped(deps);
      break;
    case 'unbound':
      break;
  }
  return chooseNewProjectPath(projectRoot, remote, binding.kind === 'unbound', deps);
}

/**
 * A monorepo set up in part still has bound projects without a folder: the terminal offers them,
 * a script hears which. A failed lookup leaves the file's word final.
 */
async function completeOrMissing(
  complete: Extract<InitPath, { path: 'complete' }>,
  remote: string,
  mapped: readonly { projectKey: string; projectRoot: string }[],
  deps: DetectDeps,
): Promise<InitPath> {
  const binding = await lookupRemoteBinding(deps, remote);
  if (binding.kind === 'unknown') {
    noteBindingCheckSkipped(deps);
  }
  if (binding.kind !== 'several') {
    return complete;
  }
  const mappedKeys = new Set(mapped.map(({ projectKey }) => projectKey));
  const unassignedKeys = binding.projectKeys.filter((key) => !mappedKeys.has(key));
  if (unassignedKeys.length === 0) {
    return complete;
  }
  if (!deps.interactive) {
    return { ...complete, unassignedKeys };
  }
  return {
    path: 'bound-several',
    projectRoot: complete.projectRoot,
    remote,
    projectKeys: binding.projectKeys,
    linked: mapped,
    complete: { ...complete, unassignedKeys },
  };
}

/** A failed lookup must not read as "nothing is bound": say the check did not happen. */
function noteBindingCheckSkipped({ console }: Pick<DetectDeps, 'console'>): void {
  console.info(
    'Could not check whether this repository is already bound; continuing without that check.',
    'stderr',
  );
}

function lookupRemoteBinding(
  { auth, http }: DetectDeps,
  remote: string,
): Promise<GitRemoteBinding> {
  return new ProjectBindingsClient(http).resolveGitRemoteBinding(remote, auth.orgKey).match(
    (binding) => binding,
    (error): GitRemoteBinding => {
      logger.debug(`Git remote project binding lookup failed: ${error.message}`);
      return { kind: 'unknown' };
    },
  );
}

/** The repository's project belongs to another organization than the active one. */
export class RepositoryInOtherOrganizationError extends CommandFailedError {
  constructor(message: string, remediationHint: string) {
    super(message, { remediationHint });
    this.name = 'RepositoryInOtherOrganizationError';
  }
}

function otherOrganizationError(
  auth: ResolvedAuth,
  boundOrganization: string | undefined,
): RepositoryInOtherOrganizationError {
  const active = auth.orgKey ?? 'the active one';
  if (boundOrganization) {
    return new RepositoryInOtherOrganizationError(
      `This repository is bound to a project in organization '${boundOrganization}', but you are connected to '${active}'.`,
      `Run 'sonar auth org ${boundOrganization}' to switch to it.`,
    );
  }
  return new RepositoryInOtherOrganizationError(
    `This repository is bound to a project in another organization than ${active}, so it cannot be bound from here.`,
    "Run 'sonar auth org' to switch to the organization that owns it.",
  );
}

function bindingUnavailable(reason: string): InvalidOptionError {
  return new InvalidOptionError(
    `--bind is unavailable: ${reason}`,
    "Run 'sonar init' again with --link <key> to link an existing project.",
  );
}

async function chooseNewProjectPath(
  projectRoot: string,
  remote: string,
  remoteUnbound: boolean,
  deps: DetectDeps,
): Promise<InitPath> {
  const { auth, console, interactive, intent, telemetry } = deps;
  const noProject: NoProjectPath = { path: 'no-project', projectRoot, remote, remoteUnbound };
  // The import needs the repository slug, so a remote without one is never offered for binding.
  const repositorySlug = remoteRepositorySlug(remote);
  if (repositorySlug === null) {
    if (intent?.kind === 'bind') {
      throw bindingUnavailable(
        'the git remote is not a GitHub, Azure DevOps, GitLab.com, or Bitbucket Cloud repository.',
      );
    }
    return noProject;
  }
  // Without a terminal, binding is the default: nobody is there to decline it.
  const bindWithoutPrompt = intent?.kind === 'bind' || (!intent && !interactive);
  if (intent && !bindWithoutPrompt) {
    return { ...noProject, repositorySlug };
  }
  // A project an earlier run created under the generated key is not bound, so the server misses it.
  const existingKey = await findProjectUnderGeneratedKey(projectRoot, remote, deps);
  if (existingKey) {
    return { path: 'link-existing', projectRoot, remote, projectKey: existingKey, remoteUnbound };
  }

  const project = telemetry?.detected('bound_new');
  project?.begin('project_bind');
  const organization =
    auth.connectionType === 'cloud' ? await resolveBindingOrganization(deps) : undefined;
  if (auth.connectionType === 'cloud' && !organization) {
    project?.record('project_bind', 'skipped');
    return noProject;
  }
  if (bindWithoutPrompt) {
    project?.record('project_bind', 'success');
    return { path: 'bound-new', projectRoot, remote, repositorySlug, organization };
  }
  const bind = requireAnswer(
    await console.confirmPrompt('Bind this repository to a new SonarQube project?', true),
  );
  project?.record('project_bind', bind ? 'success' : 'declined');
  return bind
    ? { path: 'bound-new', projectRoot, remote, repositorySlug, organization }
    : noProject;
}
