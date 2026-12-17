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
  type ClaudeManagedHooksStatus,
  detectClaudeManagedHooks,
} from '@/core/host/environment/claude-managed-settings.ts';
import type { CliState } from '@/core/state/state.ts';
import type { Console } from '@/core/ui/console.ts';

import {
  LEGACY_SONAR_SECRETS_HOOKS_FEATURE_ID,
  SECRETS_DETECTION_FEATURE_ID,
} from '../integrate/_common/features/secrets-detection-feature.ts';
import { isVortexFeature } from '../integrate/_common/vortex.ts';
import { checkAntigravitySecretsHookFile } from '../integrate/antigravity/health.ts';
import { resolveAntigravityHooksJsonPathForScope } from '../integrate/antigravity/hooks.ts';

export interface HooksStatus {
  config: 'configured' | 'invalid' | 'not_configured' | 'blocked';
  managedHooks?: ClaudeManagedHooksStatus;
}

export function renderManagedHooks(
  status: ClaudeManagedHooksStatus,
  console: Console,
  installed = true,
): void {
  console.text(`    • Managed hooks only: ${status.managedHooksOnly.state.replace('-', ' ')}`);
  if (status.disableAllHooks.state !== 'not-found') {
    console.text(`    • All hooks disabled: ${status.disableAllHooks.state}`);
  }
  if (installed && status.blocked) console.text(`    • Hooks: BLOCKED (${status.blockingSetting})`);
}

export function addClaudeManagedHooksStatus(
  state: CliState,
  statuses: Map<string, HooksStatus>,
): void {
  const integration = state.integrations.installed.find((i) => i.integrationId === 'claude-code');
  if (!integration) return;
  const managedHooks = detectClaudeManagedHooks();
  const roots = new Set<string>(integration.features.map((feature) => feature.targetRoot));
  for (const root of roots) {
    const installed = integration.features.some(
      (feature) =>
        feature.targetRoot === root &&
        (feature.featureId === SECRETS_DETECTION_FEATURE_ID ||
          feature.featureId === LEGACY_SONAR_SECRETS_HOOKS_FEATURE_ID ||
          isVortexFeature(feature)),
    );
    const config = managedHooks.blocked ? 'blocked' : 'configured';
    statuses.set(`claude-code:${root}`, {
      config: installed ? config : 'not_configured',
      managedHooks,
    });
  }
}

export function getIntegrationHooksStatusMap(
  state: CliState,
  antigravityFeatures: Array<{ scope: 'project' | 'global'; targetRoot: string }>,
): Map<string, HooksStatus> {
  const statuses = new Map<string, HooksStatus>();
  for (const feature of antigravityFeatures) {
    const path = resolveAntigravityHooksJsonPathForScope(feature.scope, feature.targetRoot);
    statuses.set(`antigravity:${feature.targetRoot}`, {
      config: checkAntigravitySecretsHookFile(path),
    });
  }
  addClaudeManagedHooksStatus(state, statuses);
  return statuses;
}
