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

import type { AutoscanEligibility } from '@/commands/import/import-api.ts';
import type { ResolvedOrg } from '@/commands/import/resolve-options.ts';
import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';

import type { LinkedProjectIssue, LinkedProjectProblem } from './steps/linked-projects.ts';
import type { InitFailureReason } from './telemetry/init-telemetry.ts';

/**
 * The onboarding path `sonar init` selected, before anything ran.
 * `projectRoot` is always the directory `init` was pointed at (its folder argument, default the current one).
 * `remote` is the git origin URL without embedded credentials.
 */
export type InitPath =
  | { path: 'choose-folders'; projectRoot: string }
  /**
   * Nothing to do: `.sonar-config.json` already links this directory to the active connection.
   * `projects` is a list because `.sonar-config.json` can map several projects, for a monorepo.
   */
  | {
      path: 'complete';
      projectRoot: string;
      projects: readonly { projectKey: string; projectRoot: string }[];
      /** Projects the server binds to the repository that the file gives no folder yet. */
      unassignedKeys?: readonly string[];
    }
  /**
   * A project of the active organization already exists for this repository: the server binds the
   * git remote to it, or it is the project an earlier run generated the key of (then `remote` may
   * be absent).
   */
  | {
      path: 'link-existing';
      projectRoot: string;
      remote?: string;
      projectKey: string;
      /** The key came from `--link <key>`: nothing found it, so it is checked before linking. */
      requested?: boolean;
      /** The server binds the git remote to no project, so the generated-key project stays unbound. */
      remoteUnbound?: boolean;
    }
  /**
   * The server binds the git remote to several projects of the active organization, a monorepo.
   * Nothing is linked until each project is given its folder.
   */
  | {
      path: 'bound-several';
      projectRoot: string;
      remote: string;
      projectKeys: readonly string[];
      /**
       * Every project `.sonar-config.json` maps, with its folder, bound or not: a ticked folder keeps
       * the project it is mapped to.
       */
      linked: readonly { projectKey: string; projectRoot: string }[];
      /** The file already linked this directory: what the run reports if the user backs out. */
      complete?: Extract<InitPath, { path: 'complete' }>;
    }
  /** No project exists yet and the user agreed to bind the new one to the repository. */
  | {
      path: 'bound-new';
      projectRoot: string;
      remote: string;
      /** The import slug derived by `remoteRepositorySlug` for this remote. */
      repositorySlug: string;
      /** Cloud reuses its preflight organization; Server binding does not need one. */
      organization?: ResolvedOrg;
    }
  /**
   * No project was found and none is bound to the repository: there is no git remote (`remote`
   * absent), the platform cannot be bound, or the user declined or could not be asked.
   * `repositorySlug` is set when binding was possible but not chosen, so it can still be offered.
   */
  | {
      path: 'no-project';
      projectRoot: string;
      remote?: string;
      repositorySlug?: string;
      /** The server binds the git remote to no project. */
      remoteUnbound?: boolean;
    };

/**
 * What happened to one mapped root of a monorepo. `path` is relative to the repository root. The
 * kinds that carry a `projectKey` mirror `InitOutcome`: the root ended up mapped to that project.
 */
export type MonorepoRootResult =
  | {
      path: string;
      /**
       * `configured`: nothing to do; `linked`: an existing project was mapped; `bound`: a project
       * bound to the repository was created and mapped.
       */
      kind: 'configured' | 'linked' | 'bound';
      projectKey: string;
      /** Only for `configured`: the server the file records, which may not be the active one. */
      serverUrl?: string;
    }
  /** `--dry-run`: the root would be mapped to the existing project; nothing was written. */
  | { path: string; kind: 'would-link'; projectKey: string }
  /** `--dry-run`: the project would be created bound to the repository and mapped; nothing was created. */
  | { path: string; kind: 'would-bind'; projectKey: string }
  /** The file links the root, but the remote cannot confirm the project; nothing was created. */
  | { path: string; kind: 'unavailable'; projectKey: string; problem: LinkedProjectProblem }
  /** `<folder>=<key>` names another key than the one the file maps the root to; the file was left as it is. */
  | { path: string; kind: 'conflict'; projectKey: string; recordedKey: string }
  /** The user left the root out, or declined the confirmation for it. */
  | { path: string; kind: 'skipped' }
  /** `failure` classifies the error for telemetry, which never sees `reason`. */
  | { path: string; kind: 'failed'; reason: string; failure?: InitFailureReason };

export type DryRunRootResult = Extract<MonorepoRootResult, { kind: 'would-link' | 'would-bind' }>;

export function isDryRunRootResult(root: MonorepoRootResult): root is DryRunRootResult {
  return root.kind === 'would-link' || root.kind === 'would-bind';
}

/** What a `--dry-run` found it would do on the selected path, for the directory `projectRoot`. */
export type DryRunAction =
  | { type: 'link'; projectKey: string; projectRoot: string }
  /** The project key is only known once the import creates it. */
  | {
      type: 'bind';
      projectRoot: string;
      repositorySlug: string;
      organization?: string;
      /** Linking the Cloud organization or connecting a Server token takes a browser step. */
      authorizationNeeded: boolean;
    };

/** What `sonar init` ended with once the selected path ran. */
export type InitOutcome =
  /** `--dry-run`: the path was followed up to its first write, and nothing was written. */
  | { kind: 'dry-run'; action: DryRunAction }
  /**
   * `.sonar-config.json` already linked this directory to the active connection. `projectKeys` are
   * those the remote did not rule out; `issues` are the links it could not confirm.
   */
  | {
      kind: 'complete';
      projectKeys: readonly string[];
      issues: readonly LinkedProjectIssue[];
      /** Projects bound to the repository without a folder yet, so not everything is set up. */
      unassignedKeys?: readonly string[];
    }
  /** The directory `projectRoot` was mapped to a project that already existed on the server. */
  | { kind: 'linked'; projectKey: string; projectRoot: string }
  /** A project bound to the repository was created and mapped to the directory `projectRoot`. */
  | {
      kind: 'bound';
      projectKey: string;
      projectRoot: string;
      automaticAnalysis?: AutoscanEligibility;
    }
  /** Nothing was linked or created: the user declined, or no project could be found or created. */
  | { kind: 'declined' }
  /**
   * The account has no organization and the user declined to create one: nothing was created.
   * `serverUrl` is the SonarQube Cloud server that was signed in to, when known.
   */
  | { kind: 'no-organization'; serverUrl?: string }
  /** The user is onboarding a monorepo: each mapped root ran its own path, in file order. */
  | { kind: 'monorepo'; roots: readonly MonorepoRootResult[] }
  /** The user is onboarding a monorepo, but `.sonar-config.json` maps no root. */
  | { kind: 'no-monorepo-roots' };

export type LinkExistingPath = Extract<InitPath, { path: 'link-existing' }>;
export type BoundNewPath = Extract<InitPath, { path: 'bound-new' }>;
export type NoProjectPath = Extract<InitPath, { path: 'no-project' }>;

export interface InitRunResult {
  outcome: InitOutcome;
  auth?: ResolvedAuth;
  /** This run signed the user in, rather than reusing a login. */
  signedIn?: boolean;
  login?: string | null;
}
