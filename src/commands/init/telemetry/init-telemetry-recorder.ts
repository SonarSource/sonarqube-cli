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

import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { findGitRoot, getGitRemote } from '@/core/host/git/discover.ts';
import { stripGitRemoteUrlUserinfo } from '@/core/server/git-remote-url.ts';
import { resolveProjectUuids } from '@/core/telemetry/project-uuid.ts';
import { hashRepoRoot } from '@/core/telemetry/repo-id.ts';

import { classifyRemoteHost } from '../remote-host.ts';
import { classifyInitFailure } from './failure-reason.ts';
import {
  buildInitExecutedFact,
  buildProjectInitFact,
  encodeStep,
  type InitFailureReason,
  type InitPathId,
  type InitRemoteHost,
  type InitStepId,
  type InitStepOutcome,
  type ProjectInitPayload,
  type ProjectStepId,
  type RunStepId,
  toProjectFailureReason,
} from './init-telemetry.ts';

// A failed sign-in with no more specific cause is an authentication failure.
const FALLBACK_REASONS: Partial<Record<InitStepId, InitFailureReason>> = { login: 'auth' };

interface Stop<S extends InitStepId> {
  step: S | null;
  reason: InitFailureReason;
}

/** Steps reached in order, with the one in progress, so a thrown error lands on the right step. */
class StepLog<S extends InitStepId> {
  private readonly steps: { step: S; outcome: InitStepOutcome }[] = [];
  private pending: S | undefined;
  private declined: S | undefined;
  stop: Stop<S> | undefined;

  begin(step: S): void {
    this.pending = step;
  }

  record(step: S, outcome: InitStepOutcome): void {
    this.steps.push({ step, outcome });
    if (outcome === 'declined') {
      this.declined = step;
    }
    if (this.pending === step) {
      this.pending = undefined;
    }
  }

  inProgress(): S | undefined {
    return this.pending;
  }

  has(step: S): boolean {
    return this.steps.some((entry) => entry.step === step);
  }

  outcome(step: S): InitStepOutcome | undefined {
    return [...this.steps].reverse().find((entry) => entry.step === step)?.outcome;
  }

  /** Marks the step in progress, if any, as failed; the first stop recorded wins. */
  fail(error: unknown): Stop<S> {
    if (this.stop) {
      return this.stop;
    }
    const step = this.pending ?? null;
    if (step) {
      this.record(step, 'failed');
    }
    this.stop = {
      step,
      reason: classifyInitFailure(error, step ? FALLBACK_REASONS[step] : undefined),
    };
    return this.stop;
  }

  stopAt(step: S, reason: InitFailureReason): void {
    this.stop ??= { step, reason };
  }

  lastDeclined(): S | undefined {
    return this.declined;
  }

  encoded(): `${S}:${InitStepOutcome}`[] {
    return this.steps.map(({ step, outcome }) => encodeStep(step, outcome));
  }
}

/** One project root of the run: the path it took, its steps and where it stopped. */
export class ProjectInitRecorder {
  private readonly log = new StepLog<ProjectStepId>();
  private projectKey: string | undefined;

  constructor(
    readonly index: number,
    private path: InitPathId,
    readonly label?: string,
  ) {}

  initPath(): InitPathId {
    return this.path;
  }

  setPath(path: InitPathId): void {
    this.path = path;
  }

  setProjectKey(projectKey: string): void {
    this.projectKey = projectKey;
  }

  begin(step: ProjectStepId): void {
    this.log.begin(step);
  }

  record(step: ProjectStepId, outcome: InitStepOutcome): void {
    this.log.record(step, outcome);
  }

  inProgress(): ProjectStepId | undefined {
    return this.log.inProgress();
  }

  has(step: ProjectStepId): boolean {
    return this.log.has(step);
  }

  fail(error: unknown): Stop<ProjectStepId> {
    return this.log.fail(error);
  }

  stopAt(step: ProjectStepId, reason: InitFailureReason): void {
    this.log.stopAt(step, reason);
  }

  lastDeclined(): ProjectStepId | undefined {
    return this.log.lastDeclined();
  }

  key(): string | undefined {
    return this.projectKey;
  }

  payload(projectUuid: string | null): ProjectInitPayload {
    const { stop } = this.log;
    return {
      init_path: this.path,
      steps: this.log.encoded(),
      stopped_at: stop?.step ?? null,
      failure_reason: stop ? toProjectFailureReason(stop.reason) : null,
      project_index: this.index,
      project_uuid: projectUuid,
    };
  }
}

export interface InitRunContext {
  auth: ResolvedAuth | undefined;
  isInteractive: boolean;
  remoteHost: InitRemoteHost | null;
  repoRoot: string | null;
}

/**
 * Collects what one `sonar init` run reached, then records one CliInitExecuted fact and one
 * CliProjectInitCreationAttempted fact per project root, or none when the roots were never known.
 */
export class InitTelemetryRecorder {
  private readonly log = new StepLog<RunStepId>();
  private projects: ProjectInitRecorder[] | undefined;
  private active: ProjectInitRecorder | undefined;
  private runStop: Stop<InitStepId> | undefined;
  private isMonorepo = false;

  /**
   * The run sets up several folders. Mark it before onboarding them, so errors and refusals are
   * reported for the run rather than for one project.
   */
  markMonorepo(): void {
    this.isMonorepo = true;
  }

  begin(step: RunStepId): void {
    this.log.begin(step);
  }

  record(step: RunStepId, outcome: InitStepOutcome): void {
    this.log.record(step, outcome);
  }

  outcome(step: RunStepId): InitStepOutcome | undefined {
    return this.log.outcome(step);
  }

  has(step: RunStepId): boolean {
    return this.log.has(step);
  }

  /**
   * The roots are known: the run reports one project event per path, in this order. `labels`
   * name the roots, so a step that handles several of them can find each one.
   */
  setProjects(paths: readonly InitPathId[], labels?: readonly string[]): ProjectInitRecorder[] {
    this.projects = paths.map(
      (path, index) => new ProjectInitRecorder(index, path, labels?.[index]),
    );
    this.active = this.projects.length === 1 ? this.projects[0] : undefined;
    return this.projects;
  }

  /** A single-project run knows its directory's path once detection settles; later calls update it. */
  detected(path: InitPathId): ProjectInitRecorder {
    if (!this.projects) {
      this.log.record('detect', path === 'already_done' ? 'already_done' : 'success');
      this.setProjects([path]);
    }
    const [project] = this.projects ?? [];
    project.setPath(path);
    return project;
  }

  project(index: number): ProjectInitRecorder | undefined {
    return this.projects?.[index];
  }

  projectLabelled(label: string): ProjectInitRecorder | undefined {
    return this.projects?.find((project) => project.label === label);
  }

  /** The root a thrown error is attributed to while it is being onboarded. */
  setActiveProject(project: ProjectInitRecorder | undefined): void {
    this.active = project;
  }

  /**
   * Attributes the error to the step in progress. A single-project run ends with its project, so
   * the run stops at the project's step; a monorepo run only names its own steps.
   */
  fail(error: unknown): void {
    if (this.runStop) {
      return;
    }
    const project = this.active?.inProgress() ? this.active : undefined;
    if (!this.log.inProgress() && project) {
      const stop = project.fail(error);
      this.runStop = this.isMonorepo ? { step: null, reason: stop.reason } : stop;
      return;
    }
    this.runStop = this.log.fail(error);
  }

  stopAt(step: InitStepId, reason: InitFailureReason): void {
    this.runStop ??= { step, reason };
  }

  /** The user declined every option, which the run reports as a cancellation at the last refusal. */
  stopAtDeclined(): boolean {
    const project = this.isMonorepo ? undefined : this.active;
    const projectStep = project?.lastDeclined();
    if (project && projectStep) {
      project.stopAt(projectStep, 'cancelled');
      this.runStop ??= { step: projectStep, reason: 'cancelled' };
      return true;
    }
    const runStep = this.log.lastDeclined();
    // A run that ends with nothing created, but where nothing was declined, was not cancelled.
    if (runStep) {
      this.runStop ??= { step: runStep, reason: 'cancelled' };
      return true;
    }
    return false;
  }

  /** Records the run's facts on `ctx`, once the run has ended. */
  async emit(ctx: CommandInvocationContext, run: InitRunContext): Promise<void> {
    const projects = this.projects ?? [];
    const uuids = await resolveUuids(projects, run.auth);
    ctx.recordTelemetry(
      buildInitExecutedFact(
        {
          steps: this.log.encoded(),
          stopped_at: this.runStop?.step ?? null,
          failure_reason: this.runStop?.reason ?? null,
          project_count: projects.length,
          is_interactive: run.isInteractive,
          is_monorepo: this.isMonorepo,
          remote_host: run.remoteHost,
          repo_id: hashRepoRoot(run.repoRoot),
        },
        run.auth,
      ),
      ...projects.map((project, index) =>
        buildProjectInitFact(project.payload(uuids[index]), run.auth),
      ),
    );
  }
}

async function resolveUuids(
  projects: readonly ProjectInitRecorder[],
  auth: ResolvedAuth | undefined,
): Promise<(string | null)[]> {
  const keyed = projects.flatMap((project, index) => {
    const projectKey = project.key();
    return auth && projectKey ? [{ index, auth, projectKey }] : [];
  });
  const uuids: (string | null)[] = projects.map(() => null);
  if (keyed.length === 0) {
    return uuids;
  }
  const resolved = await resolveProjectUuids(keyed);
  keyed.forEach(({ index }, position) => {
    uuids[index] = resolved[position];
  });
  return uuids;
}

/** The repository facts the run event carries; any lookup failure leaves them out. */
export async function describeInitRun(
  pathOption: string | undefined,
  isInteractive: boolean,
  auth: ResolvedAuth | undefined,
): Promise<InitRunContext> {
  try {
    const { gitRoot, isGit } = findGitRoot(resolve(process.cwd(), pathOption ?? '.'));
    if (!isGit) {
      return { auth, isInteractive, remoteHost: null, repoRoot: null };
    }
    const remote = await getGitRemote(gitRoot);
    return {
      auth,
      isInteractive,
      remoteHost: classifyRemoteHost(remote ? stripGitRemoteUrlUserinfo(remote) : undefined),
      repoRoot: gitRoot,
    };
  } catch {
    return { auth, isInteractive, remoteHost: null, repoRoot: null };
  }
}
