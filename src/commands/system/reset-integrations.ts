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

import {
  type IntegrationDeclaration,
  integrationInstaller,
  type IntegrationRegistry,
  makeContext,
} from '@/core/framework/features';
import { removeInstalledFeature } from '@/core/framework/features/installation-recorder.ts';
import type {
  CliState,
  InstalledIntegration,
  InstalledIntegrationFeature,
} from '@/core/state/state.ts';
import { type Console, type PhaseItem, phaseItem } from '@/core/ui/console.ts';

export type RemovedIntegrationFeature = Pick<
  InstalledIntegrationFeature,
  'featureId' | 'scope' | 'targetRoot'
> & { integrationStateId: string };

export interface IntegrationResetResult {
  item: PhaseItem;
  integrationFeatures: RemovedIntegrationFeature[];
}

type FeatureRemoveOutcome =
  { status: 'removed'; feature: RemovedIntegrationFeature } | { status: 'failed'; message: string };

interface DeclarativeIntegrationReset {
  integrationFeatures: RemovedIntegrationFeature[];
  failed: string[];
  removedFeatures: number;
}

export async function removeAllIntegrations(
  state: CliState,
  supportedIntegrations: IntegrationRegistry,
  console: Console,
): Promise<IntegrationResetResult> {
  const declarative = await removeDeclarativeIntegrations(state, supportedIntegrations, console);

  return {
    item: buildIntegrationPhaseItem(declarative.removedFeatures, declarative.failed),
    integrationFeatures: declarative.integrationFeatures,
  };
}

async function removeDeclarativeIntegrations(
  state: CliState,
  supportedIntegrations: IntegrationRegistry,
  console: Console,
): Promise<DeclarativeIntegrationReset> {
  const integrationFeatures: RemovedIntegrationFeature[] = [];
  const failed: string[] = [];
  let removedFeatures = 0;

  const removals = removeFeaturesSequentially(state, supportedIntegrations, console);
  for await (const outcome of removals) {
    if (outcome.status === 'removed') {
      integrationFeatures.push(outcome.feature);
      removedFeatures += 1;
    } else {
      failed.push(outcome.message);
    }
  }

  return { integrationFeatures, failed, removedFeatures };
}

async function* removeFeaturesSequentially(
  state: CliState,
  supportedIntegrations: IntegrationRegistry,
  console: Console,
): AsyncGenerator<FeatureRemoveOutcome> {
  const remaining = structuredClone(state);
  for (const installed of state.integrations.installed) {
    const declaration = supportedIntegrations.get(installed.integrationId);
    if (!declaration) {
      yield { status: 'failed', message: installed.integrationId + ': unknown integration' };
      continue;
    }

    for (const installedFeature of installed.features) {
      yield tryRemoveInstalledFeature(remaining, installed, installedFeature, declaration, console);
    }
  }
}

async function tryRemoveInstalledFeature(
  state: CliState,
  installed: InstalledIntegration,
  installedFeature: InstalledIntegrationFeature,
  declaration: IntegrationDeclaration,
  console: Console,
): Promise<FeatureRemoveOutcome> {
  const featureDeclaration = declaration.features.find(
    (feature) => feature.id === installedFeature.featureId,
  );
  if (!featureDeclaration) {
    return {
      status: 'failed',
      message: `${installed.integrationId}.${installedFeature.featureId}: unknown feature`,
    };
  }

  // There is no dedicated "remove" execution mode: removeFeature only invokes
  // resource.remove / operation.undo, none of which branch on executionMode.
  // 'install' is passed to satisfy makeContext; revisit if any undo path ever
  // needs to distinguish a reset from an install.
  const context = makeContext(
    state,
    installedFeature.targetRoot,
    installedFeature.scope,
    'install',
    undefined,
    true,
    installedFeature.attrs,
    console,
  );

  try {
    await integrationInstaller.removeFeature(context, featureDeclaration);
    // Later removals only need to preserve the owners still present.
    removeInstalledFeature(state, context, declaration, featureDeclaration);
    return {
      status: 'removed',
      feature: {
        integrationStateId: installed.id,
        featureId: installedFeature.featureId,
        scope: installedFeature.scope,
        targetRoot: installedFeature.targetRoot,
      },
    };
  } catch (err) {
    return {
      status: 'failed',
      message: `${installed.integrationId}.${installedFeature.featureId}: ${(err as Error).message}`,
    };
  }
}

function buildIntegrationPhaseItem(totalRemoved: number, failed: string[]): PhaseItem {
  if (failed.length > 0) {
    const counts =
      totalRemoved > 0
        ? `${totalRemoved} removed, ${failed.length} failed`
        : `${failed.length} failed`;
    return phaseItem('Integrations', 'warn', `${counts}: ${failed.join('; ')}`);
  }

  if (totalRemoved > 0) {
    const label = totalRemoved === 1 ? 'target' : 'targets';
    return phaseItem('Integrations', 'done', `Removed ${totalRemoved} integration ${label}.`);
  }

  return phaseItem('Integrations', 'info', 'Nothing to remove.');
}
