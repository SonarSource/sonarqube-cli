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

// Binds the new roots of a monorepo to the repository with one `import --monorepo` call.

import { CloudBackend } from '@/commands/import/cloud-backend.ts';
import { ImportApiClient } from '@/commands/import/import-api.ts';
import type { ImportPlan } from '@/commands/import/import-backend.ts';
import { resolveAlmKey, type ResolvedOrg } from '@/commands/import/resolve-options.ts';
import { ServerImportUnavailableError } from '@/commands/import/server/server-import-api.ts';
import { ServerImportDeclinedError } from '@/commands/import/server-backend.ts';
import { InvalidOptionError } from '@/core/commands/command-error.ts';
import type { Console } from '@/core/ui/console.ts';
import { QuietConsole } from '@/core/ui/quiet-console.ts';

import { requireAnswer } from '../answer.ts';
import type { MonorepoRootResult } from '../init-outcome.ts';
import { remoteRepositorySlug } from '../remote-host.ts';
import { classifyInitFailure } from '../telemetry/failure-reason.ts';
import type { InitFailureReason, InitStepOutcome } from '../telemetry/init-telemetry.ts';
import { authorizeUnlessLinked, createServerBindingBackend, notLinkedError } from './bind.ts';
import { resolveBindingOrganization } from './binding-organization.ts';
import type { DetectDeps } from './detect.ts';
import { describeFailure, isRunFatal } from './linked-projects.ts';
import { writeMapping } from './mapping.ts';

/** A root whose project does not exist yet, with the project to create for it. */
export interface BindableRoot {
  /** Relative to the repository root, for display and the summary. */
  path: string;
  projectRoot: string;
  projectKey: string;
  projectName: string;
}

/**
 * The repository slug the new roots can be bound through, or null when they cannot be: binding
 * needs a supported public remote.
 */
function bindableSlug(remote: string | undefined): string | null {
  if (!remote) {
    return null;
  }
  return remoteRepositorySlug(remote);
}

/**
 * Nothing creates a project without binding, so a root left without one fails with how to map one.
 * `--bind` is suggested only when it could create the root's project.
 */
export function noProjectForRoot(
  path: string,
  bindable: boolean,
  failure: InitFailureReason = bindable ? 'cancelled' : 'no_project_available',
): MonorepoRootResult {
  const bind = bindable ? ', or use --bind' : '';
  return {
    path,
    kind: 'failed',
    failure,
    reason: `No project was linked or created: creating one without repository binding is not supported. Name an existing project with sonar init ${path}=<project key>${bind}.`,
  };
}

function allFailed(
  roots: readonly Pick<BindableRoot, 'path'>[],
  reason: string,
  failure?: InitFailureReason,
): MonorepoRootResult[] {
  return roots.map(({ path }) => ({ path, kind: 'failed', reason, failure }));
}

function recordBindDecision(
  roots: readonly Pick<BindableRoot, 'path'>[],
  { telemetry }: DetectDeps,
  outcome: InitStepOutcome,
  failure?: InitFailureReason,
): void {
  for (const { path } of roots) {
    const project = telemetry?.projectLabelled(path);
    project?.record('project_bind', outcome);
    if (failure) project?.stopAt('project_bind', failure);
  }
}

const BIND_UNAVAILABLE_REASON =
  '--bind is unavailable: it needs a GitHub, Azure DevOps, GitLab.com, or Bitbucket Cloud git remote. Nothing was created.';

/** `--bind` that cannot bind stops every root it would change, so no root is left partly applied. */
export function failBindUnavailable(
  roots: readonly Pick<BindableRoot, 'path'>[],
  deps: DetectDeps,
): MonorepoRootResult[] {
  recordBindDecision(roots, deps, 'failed');
  return allFailed(roots, BIND_UNAVAILABLE_REASON);
}

/** Whether new roots can be created and bound here, so a prompt offers creation only where it works. */
export function canBindNewRoots(remote: string | undefined): boolean {
  return bindableSlug(remote) !== null;
}

/**
 * Provisions every root through one batched import. A repository takes its monorepo binding once,
 * so this never runs per root. Resolves to each root's result, or to undefined when the roots are
 * not bound: the user declined, or the repository cannot be bound.
 */
export async function bindNewRoots(
  roots: readonly BindableRoot[],
  remote: string | undefined,
  deps: DetectDeps,
): Promise<MonorepoRootResult[] | undefined> {
  if (roots.length === 0) {
    return undefined;
  }
  // `--bind` is the consent to bind, so what it cannot do is reported as a failure.
  const required = deps.intent?.kind === 'bind';
  const slug = bindableSlug(remote);
  if (slug === null) {
    recordBindDecision(roots, deps, required ? 'failed' : 'skipped');
    return required ? allFailed(roots, BIND_UNAVAILABLE_REASON) : undefined;
  }
  let org: ResolvedOrg | undefined;
  if (deps.auth.connectionType === 'cloud') {
    org = await resolveCloudOrganization(roots, deps);
    if (!org) return undefined;
  }
  const { console } = deps;
  const noun = roots.length === 1 ? 'project' : 'projects';
  // Without a terminal, binding is the default: nobody is there to decline it.
  const consent =
    required ||
    !deps.interactive ||
    requireAnswer(
      await console.confirmPrompt(
        `Bind the ${roots.length} new ${noun} to the repository '${slug}'?`,
        true,
      ),
    );
  if (org || !consent) recordBindDecision(roots, deps, consent ? 'success' : 'declined');
  if (!consent) {
    return undefined;
  }

  return org
    ? bindCloudRoots(roots, slug, noun, org, deps)
    : bindServerRoots(roots, slug, noun, deps);
}

async function resolveCloudOrganization(
  roots: readonly BindableRoot[],
  deps: DetectDeps,
): Promise<ResolvedOrg | undefined> {
  let org: ResolvedOrg | undefined;
  try {
    org = await resolveBindingOrganization(deps);
  } catch (error) {
    recordBindDecision(roots, deps, 'failed', classifyInitFailure(error));
    throw error;
  }
  if (!org) {
    recordBindDecision(roots, deps, 'skipped', 'permission');
    return undefined;
  }
  return org;
}

async function bindCloudRoots(
  roots: readonly BindableRoot[],
  slug: string,
  noun: string,
  org: ResolvedOrg,
  deps: DetectDeps,
): Promise<MonorepoRootResult[] | undefined> {
  const required = deps.intent?.kind === 'bind';
  const { auth, http, console, dryRun } = deps;
  const api = new ImportApiClient(http);
  const linkedAlmKey = await resolveAlmKey(api, org.key, org.almKey);
  // The browser authorization and the import both change things, so a preview stops short of them.
  if (dryRun) {
    // A real run without a terminal fails here, so its preview must fail too.
    if (!linkedAlmKey && !deps.interactive) {
      throw notLinkedError(auth, org.key);
    }
    return previewBindings(roots, org.key, !linkedAlmKey, console);
  }
  // One authorization serves every root: the batch below reuses the key it returns.
  const almKey = await authorizeUnlessLinked(linkedAlmKey, api, auth, org.key, deps);
  if (!almKey) {
    return required
      ? allFailed(roots, 'The organization authorization was declined. Nothing was created.')
      : undefined;
  }
  return importBatch(roots, slug, noun, { ...org, almKey }, api, deps);
}

async function bindServerRoots(
  roots: readonly BindableRoot[],
  slug: string,
  noun: string,
  deps: DetectDeps,
): Promise<MonorepoRootResult[] | undefined> {
  const { console, interactive, dryRun } = deps;
  const backend = createServerBindingBackend(deps);
  const options = {
    repo: [slug],
    dopSetting: deps.dopSetting,
    nonInteractive: !interactive,
    allowImportedRepo: true,
  };
  let bindOutcome: InitStepOutcome = 'success';
  let bindFailure: InitFailureReason | undefined;
  try {
    if (dryRun) {
      const preview = await backend.prepare(options, console, true);
      if (preview.authorizationNeeded) {
        console.info(
          'The DevOps platform personal access token would first be connected in the browser.',
        );
      }
      return roots.map(({ path, projectKey }) => ({ path, kind: 'would-bind', projectKey }));
    }
    const plan = await backend.plan(options, console);
    return await importPlannedBatch(roots, slug, noun, plan, deps);
  } catch (error) {
    if (error instanceof ServerImportDeclinedError) {
      bindOutcome = 'declined';
    } else if (error instanceof ServerImportUnavailableError && deps.intent?.kind !== 'bind') {
      bindOutcome = 'skipped';
    } else {
      bindOutcome = 'failed';
      // A rethrown error ends the run before any root records its own stop.
      if (isRunFatal(error) || error instanceof InvalidOptionError) {
        bindFailure = classifyInitFailure(error);
      }
    }
    return handleServerBindingFailure(roots, deps, error);
  } finally {
    recordBindDecision(roots, deps, bindOutcome, bindFailure);
  }
}

function handleServerBindingFailure(
  roots: readonly BindableRoot[],
  deps: DetectDeps,
  error: unknown,
): MonorepoRootResult[] | undefined {
  const { console } = deps;
  const required = deps.intent?.kind === 'bind';
  if (error instanceof ServerImportDeclinedError) {
    return required
      ? allFailed(
          roots,
          'The personal access token was not connected. Nothing was created.',
          'cancelled',
        )
      : undefined;
  }
  if (error instanceof ServerImportUnavailableError && !required) {
    console.warn(error.message);
    if (error.remediationHint) console.info(error.remediationHint);
    return roots.map(({ path }) => noProjectForRoot(path, false));
  }
  if (isRunFatal(error) || error instanceof InvalidOptionError) throw error;
  return allFailed(roots, describeFailure(error), classifyInitFailure(error));
}

function previewBindings(
  roots: readonly BindableRoot[],
  organizationKey: string,
  authorizationNeeded: boolean,
  console: Console,
): MonorepoRootResult[] {
  if (authorizationNeeded) {
    console.info(
      `Organization '${organizationKey}' is not linked to your DevOps platform yet: that would first be authorized in the browser.`,
    );
  }
  return roots.map(({ path, projectKey }) => ({ path, kind: 'would-bind', projectKey }));
}

async function importBatch(
  roots: readonly BindableRoot[],
  slug: string,
  noun: string,
  org: ResolvedOrg,
  api: ImportApiClient,
  deps: DetectDeps,
): Promise<MonorepoRootResult[]> {
  const { auth, console } = deps;
  let plan: ImportPlan;
  try {
    // A repository that already has bound projects may take more: that is what `import --monorepo` does.
    plan = await new CloudBackend(api, auth.orgKey, auth.serverUrl, org).plan(
      { repo: [slug], nonInteractive: true, allowImportedRepo: true },
      new QuietConsole(console),
    );
  } catch (error) {
    if (isRunFatal(error)) {
      throw error;
    }
    // The repository cannot be imported at all, which every root shares; the summary says so per root.
    return allFailed(roots, describeFailure(error), classifyInitFailure(error));
  }
  return importPlannedBatch(roots, slug, noun, plan, deps);
}

async function importPlannedBatch(
  roots: readonly BindableRoot[],
  slug: string,
  noun: string,
  plan: ImportPlan,
  deps: DetectDeps,
): Promise<MonorepoRootResult[]> {
  const { console } = deps;
  const { selection } = plan;
  if (selection.kind !== 'batch' || selection.repos.length !== 1) {
    const reason = selection.kind === 'batch' ? selection.skipped[0]?.reason : undefined;
    const detail = reason ? `: ${reason}` : '.';
    return allFailed(roots, `Repository '${slug}' cannot be bound${detail} Nothing was created.`);
  }

  const verdicts = new Map<string, { done: boolean; detail?: string }>();
  await console.withSpinner(`Binding ${roots.length} ${noun} to '${slug}'`, () =>
    plan.importMonorepo(
      selection.repos[0],
      roots.map(({ projectKey, projectName }) => ({ projectKey, projectName })),
      (projectKey, status, detail) => {
        if (status !== 'running') {
          verdicts.set(projectKey, { done: status === 'done', detail });
        }
      },
    ),
  );

  // Mappings are merged one at a time: each is a read-modify-write of the same file.
  return roots.reduce<Promise<MonorepoRootResult[]>>(async (previous, root) => {
    const results = await previous;
    results.push(await mapCreatedRoot(root, slug, verdicts.get(root.projectKey), deps));
    return results;
  }, Promise.resolve([]));
}

async function mapCreatedRoot(
  { path, projectRoot, projectKey }: BindableRoot,
  slug: string,
  verdict: { done: boolean; detail?: string } | undefined,
  { auth, console }: DetectDeps,
): Promise<MonorepoRootResult> {
  if (!verdict?.done) {
    return {
      path,
      kind: 'failed',
      reason: bindingFailureReason(projectKey, verdict?.detail, auth.connectionType !== 'cloud'),
    };
  }
  try {
    await writeMapping(auth, projectKey, projectRoot, console, 'created', true);
    console.success(`Created project '${projectKey}' bound to '${slug}' for ${path}.`);
    return { path, kind: 'bound', projectKey };
  } catch (error) {
    if (isRunFatal(error)) {
      throw error;
    }
    return { path, kind: 'failed', reason: describeFailure(error) };
  }
}

function bindingFailureReason(
  projectKey: string,
  detail: string | undefined,
  server: boolean,
): string {
  const reason = (detail ?? `The import did not report project '${projectKey}'.`)
    .replaceAll(/\s+/g, ' ')
    .trim();
  const editionRejected =
    /monorepo (?:bindings? )?(?:is |are )?(?:not supported|unsupported|requires?)/i.test(reason);
  // A server message that already names the edition needs no second explanation.
  const explainsEdition = /Enterprise Edition/i.test(reason);
  return server && editionRejected && !explainsEdition
    ? `${reason} Monorepo bindings require SonarQube Server Enterprise Edition or higher.`
    : reason;
}
