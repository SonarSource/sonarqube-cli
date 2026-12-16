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

import { integrateBare } from '@/commands/integrate/integrate-bare.ts';
import { AGENT_INTEGRATION_HANDLERS } from '@/commands/integrate/integration-handlers.ts';
import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { CancelledByUserError } from '@/core/commands/command-error.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { resolveLookupPaths } from '@/core/host/git/lookup-path-resolver.ts';
import { selectFeatureForLookupPaths } from '@/core/host/recorded-feature-resolver.ts';
import { tryLoadState } from '@/core/state/state-repository.ts';

import type { InitStepOutcome } from '../telemetry/init-telemetry.ts';
import type { InitTelemetryRecorder } from '../telemetry/init-telemetry-recorder.ts';

/**
 * Asks whether to set up coding agents now and runs `sonar integrate` when accepted. Onboarding has already succeeded by then, so a failure or an abort
 * inside integrate is a warning and never changes the exit code.
 */
export async function offerIntegrate(
  ctx: CommandInvocationContext,
  auth: ResolvedAuth,
  projectRoot = process.cwd(),
): Promise<Extract<InitStepOutcome, 'success' | 'declined' | 'failed'>> {
  const { console } = ctx;
  const accepted = await console.confirmPrompt(
    "Set up your coding agents with 'sonar integrate' now?",
    true,
  );
  if (!accepted) {
    return 'declined';
  }

  const integrateCtx = ctx.withAuth(auth);
  try {
    await integrateBare(integrateCtx, { agentsOnly: true });
    if (await hasCodingAgents(projectRoot)) return 'success';
    console.warn("No coding-agent setup was recorded. Run 'sonar integrate' to try again.");
    return 'failed';
  } catch (error) {
    if (error instanceof CancelledByUserError) return 'declined';
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(
      `Could not set up your coding agents: ${reason}\nThe project setup is complete. Run 'sonar integrate' to try again.`,
    );
    return 'failed';
  } finally {
    integrateCtx.telemetryFacts().forEach((fact) => {
      ctx.recordTelemetry(fact);
    });
    integrateCtx.statsFacts().forEach((fact) => {
      ctx.recordStats(() => fact);
    });
  }
}

/** What the coding-agent step ended with; `already_done` means agents were set up before this run. */
export type AgentSetupResult = Extract<
  InitStepOutcome,
  'success' | 'already_done' | 'declined' | 'failed' | 'skipped'
>;

/** Without a session (the user declined to create an organization) there is nothing to integrate with. */
export async function offerIntegrateStep(
  ctx: CommandInvocationContext,
  auth: ResolvedAuth | undefined,
  interactive: boolean,
  telemetry: InitTelemetryRecorder,
  projectRoot = process.cwd(),
): Promise<AgentSetupResult> {
  if (!auth) {
    telemetry.record('integrate', 'skipped');
    return 'skipped';
  }
  const configured = await hasCodingAgents(projectRoot);
  if (configured || !interactive) {
    const result = configured ? 'already_done' : 'skipped';
    telemetry.record('integrate', result);
    return result;
  }
  telemetry.begin('integrate');
  const result = await offerIntegrate(ctx, auth, projectRoot);
  telemetry.record('integrate', result);
  return result;
}

/** Global agent features apply everywhere; legacy project features use the shared worktree lookup. */
export async function hasCodingAgents(projectRoot: string): Promise<boolean> {
  const features = (tryLoadState()?.integrations.installed ?? [])
    .filter((integration) => Object.hasOwn(AGENT_INTEGRATION_HANDLERS, integration.integrationId))
    .flatMap((integration) => integration.features);
  if (features.some((feature) => feature.scope === 'global')) return true;
  const candidates = features
    .filter((feature) => feature.scope === 'project')
    .map((feature) => ({
      feature,
      targetRoot: feature.targetRoot,
      repoRoot: typeof feature.attrs?.repoRoot === 'string' ? feature.attrs.repoRoot : undefined,
    }));
  if (!candidates.length) return false;
  const paths = await resolveLookupPaths(
    projectRoot,
    candidates.map((candidate) => candidate.targetRoot),
  );
  return selectFeatureForLookupPaths(candidates, paths) !== undefined;
}
