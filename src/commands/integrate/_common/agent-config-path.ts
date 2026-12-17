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

import type { IntegrationContext } from '@/core/framework/features';
import type { InstalledIntegrationResource } from '@/core/state/state.ts';

/**
 * Resolves a global agent config path: during `update` (and removal, which overlays
 * `executionMode: 'update'`), prefers the recorded attr, then infers from recorded
 * resources for pre-override installs, before falling back to the live environment.
 */
export function resolveRecordedConfigPath(
  context: IntegrationContext,
  attrKey: string,
  inferFromResources: (resources: readonly InstalledIntegrationResource[]) => string | undefined,
  fallback: (targetRoot: string) => string,
): string {
  if (context.executionMode === 'update') {
    const recorded = context.attrs?.[attrKey];
    if (typeof recorded === 'string' && recorded.trim().length > 0) {
      return recorded;
    }
    const inferred = context.recordedResources
      ? inferFromResources(context.recordedResources)
      : undefined;
    if (inferred) {
      return inferred;
    }
  }
  return fallback(context.targetRoot);
}

/** Re-roots global hook scripts/commands to the agent's resolved config directory. */
export function reRootGlobalHookContext(
  context: IntegrationContext,
  resolveDir: (context: IntegrationContext) => string,
): IntegrationContext {
  if (context.scope !== 'global') return context;
  return { ...context, hookConfigRoot: resolveDir(context) };
}
