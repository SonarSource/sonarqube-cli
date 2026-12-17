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

import { isSonarQubeCloud, type ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { VORTEX_PRODUCT_URL } from '@/core/config-constants.ts';
import type {
  FeatureAvailability,
  FeatureContainer,
  IntegrationContext,
  IntegrationInvocation,
  SubfeatureDeclaration,
} from '@/core/framework/features';
import { recordedFeatureResources } from '@/core/framework/features';
import { wholeFileRemover } from '@/core/framework/resources';
import { pathComparisonKey } from '@/core/io/fs-utils.ts';
import type { SonarConnection } from '@/core/server/connection.ts';
import { SonarHttpClient } from '@/core/server/http-client.ts';
import { ScaClient } from '@/core/server/sca.ts';
import type { InstalledIntegrationFeature } from '@/core/state/state.ts';
import type { Console } from '@/core/ui/console.ts';
import { VORTEX_SERVER_UNSUPPORTED_MESSAGE } from '@/core/vortex/availability-messages.ts';
import { resolveVortexEntitlement } from '@/core/vortex/entitlement.ts';

import { isContextAugmentationSkipped } from './context-augmentation.ts';
import { VORTEX_FEATURE_PREVIEW } from './feature-constants.ts';
import type { IntegrateAgentOptions, VortexDisposition } from './types.ts';

export const VORTEX_FEATURE_ID = 'vortex';
/**
 * Claude's own vortex container id — it absorbs the old standalone
 * `sonar-sqaa-hook` container in addition to `vortex`'s own subfeatures, so
 * it can't reuse `VORTEX_FEATURE_ID` (that migration would be a no-op for
 * every user already on the plain `vortex` id).
 */
export const CLAUDE_VORTEX_FEATURE_ID = 'vortex-claude';
export const CONTEXT_AUGMENTATION_SKILL_RESOURCE_ID = 'context-augmentation-skill-file'; // retired, removal only

const KNOWN_VORTEX_FEATURE_IDS = new Set([VORTEX_FEATURE_ID, CLAUDE_VORTEX_FEATURE_ID]);

export function isVortexFeature(feature: InstalledIntegrationFeature): boolean {
  return KNOWN_VORTEX_FEATURE_IDS.has(feature.featureId);
}

/**
 * Builds an agent's Vortex container from the capabilities it supports. The
 * subfeature ids are the ids those capabilities had as standalone features, so
 * `replacedIds` migrates installs recorded before the unification into this one.
 *
 * A subfeature's availability is only evaluated once its container is available,
 * so a subfeature with no condition of its own needs no `isAvailable`.
 *
 * An agent absorbing a formerly-standalone *sibling* top-level feature (not
 * just standalone subfeatures) needs a fresh id instead of `VORTEX_FEATURE_ID`
 * — see `CLAUDE_VORTEX_FEATURE_ID` above and `claudeVortexFeature` in
 * `claude/declaration.ts`.
 */
export function createVortexFeature<TOptions extends IntegrateAgentOptions>(
  subfeatures: SubfeatureDeclaration<TOptions>[],
  legacyCagSkill?: {
    integrationId: string;
    path: (context: IntegrationContext) => string;
    requiresRecordedOwner?: boolean | ((context: IntegrationContext) => boolean);
  },
): FeatureContainer<TOptions> {
  const subfeatureIds = subfeatures.map((subfeature) => subfeature.id);

  return {
    id: VORTEX_FEATURE_ID,
    displayName: 'Vortex',
    previewDescription: VORTEX_FEATURE_PREVIEW,
    isAvailable: vortexAvailability,
    replacedIds: subfeatureIds,
    defaultInstallSubfeatureIds: subfeatureIds,
    legacyCleanups: legacyCagSkill
      ? [
          removeLegacyCagSkill(
            legacyCagSkill.integrationId,
            legacyCagSkill.path,
            legacyCagSkill.requiresRecordedOwner,
          ),
        ]
      : [],
    subfeatures,
  };
}

function removeLegacyCagSkill(
  integrationId: string,
  path: (context: IntegrationContext) => string,
  requiresRecordedOwner: boolean | ((context: IntegrationContext) => boolean) = false,
) {
  const remover = wholeFileRemover({
    id: CONTEXT_AUGMENTATION_SKILL_RESOURCE_ID,
    targetPath: path,
  });
  return {
    ...remover,
    async remove(context: IntegrationContext): Promise<void> {
      const target = pathComparisonKey(path(context));
      let canRemove =
        typeof requiresRecordedOwner === 'function'
          ? !requiresRecordedOwner(context)
          : !requiresRecordedOwner;
      for (const integration of context.state.integrations.installed) {
        const isCurrentIntegration = integration.integrationId === integrationId;
        if (isCurrentIntegration && canRemove) continue;
        const ownsTarget = integration.features
          .flatMap(recordedFeatureResources)
          .some(
            (resource) =>
              (!isCurrentIntegration || resource.id === remover.id) &&
              resource.path !== undefined &&
              pathComparisonKey(resource.path) === target,
          );
        if (!ownsTarget) continue;
        if (!isCurrentIntegration) return;
        canRemove = true;
      }
      if (canRemove) await remover.remove(context);
    },
  };
}

function vortexAvailability<TOptions extends IntegrateAgentOptions>({
  options,
}: IntegrationInvocation<TOptions>): FeatureAvailability {
  const disposition = options.vortexDisposition;
  if (disposition?.action === 'install') {
    return { available: true };
  }
  if (disposition?.action === 'remove') {
    return { available: false, unavailableReason: disposition.unavailableReason };
  }
  return { available: undefined };
}

export const VORTEX_PROMOTION_MESSAGE = `Vortex is not enabled for this organization. Learn more: ${VORTEX_PRODUCT_URL}`;

export const VORTEX_SERVER_NOT_ENTITLED_MESSAGE = `Vortex is not licensed on this SonarQube Server. Ask your administrator. Learn more: ${VORTEX_PRODUCT_URL}`;

export const VORTEX_OVER_CONSUMPTION_MESSAGE =
  'The Vortex usage limit has been reached. Installing it anyway. Vortex will resume once usage resets.';

export const VORTEX_PACKAGE_CHECK_FAILED_MESSAGE =
  'Could not verify dependency-check availability on the connected server. Proceeding without dependency-check guidance.';

export interface ResolvedVortexSetup {
  disposition: VortexDisposition;
  scaEnabled?: boolean;
}

async function resolvePackageCheckEnabled(
  { auth, httpClient }: SonarConnection,
  isServer: boolean,
  console: Console,
): Promise<boolean> {
  const client = new ScaClient(httpClient);
  const packageCheckStatus = await client
    .getPackageCheckEnablement(isServer ? 'on-premise' : 'cloud', auth.orgKey)
    .orThrow();
  if (packageCheckStatus === 'check_failed') {
    console.warn(VORTEX_PACKAGE_CHECK_FAILED_MESSAGE);
  }
  return packageCheckStatus === 'enabled';
}

/**
 * One entitlement check for all Vortex capabilities, resolving whether the
 * Vortex feature can be installed and the SCA flag its content depends on.
 */
export async function resolveVortexSetup(
  auth: ResolvedAuth,
  console: Console,
): Promise<ResolvedVortexSetup> {
  const connection: SonarConnection = {
    auth,
    httpClient: new SonarHttpClient(auth.serverUrl, auth.token),
  };
  const { status } = await resolveVortexEntitlement(connection);
  const isServer = !isSonarQubeCloud(auth.serverUrl);
  const settled = (
    action: VortexDisposition['action'],
    unavailableReason?: string,
  ): ResolvedVortexSetup => ({ disposition: { action, unavailableReason } });

  if (status === 'unsupported') {
    return settled('remove', VORTEX_SERVER_UNSUPPORTED_MESSAGE);
  }

  if (status === 'not_applicable') {
    return settled('remove', VORTEX_PROMOTION_MESSAGE);
  }

  if (status === 'check_failed' || status === 'organization_not_accessible') {
    return settled('preserve');
  }
  if (status === 'not_entitled') {
    return settled(
      'remove',
      isServer ? VORTEX_SERVER_NOT_ENTITLED_MESSAGE : VORTEX_PROMOTION_MESSAGE,
    );
  }
  if (status === 'over_consumption') {
    console.warn(VORTEX_OVER_CONSUMPTION_MESSAGE);
  }

  if (isContextAugmentationSkipped()) {
    return { ...settled('install'), scaEnabled: false };
  }

  // CAG's legacy scaEnabled flag controls dependency-check guidance.
  return {
    ...settled('install'),
    scaEnabled: await resolvePackageCheckEnabled(connection, isServer, console),
  };
}
