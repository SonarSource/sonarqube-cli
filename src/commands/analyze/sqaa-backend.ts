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

// Selects who sends a prepared run to the Vortex analysis endpoint: the CLI itself, or the analyzer process.

import { isContextAugmentationSkipped } from '@/commands/integrate/_common/context-augmentation.ts';
import { isSonarQubeCloud } from '@/core/auth/auth-resolver.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { resolveContextAugmentationBinaryPath } from '@/core/host/install/context-augmentation.ts';
import { resolveOrganizationUuidV4 } from '@/core/launch-darkly/index.ts';
import logger from '@/core/observability/logger.ts';
import type { SonarConnection } from '@/core/server/connection.ts';
import type { Console } from '@/core/ui/console.ts';

import type { RunTally } from './sqaa-analysis.ts';
import { SqaaDelegatedBackend } from './sqaa-delegated-backend.ts';
import { sqaaDirectBackend } from './sqaa-direct-backend.ts';
import type { PreparedSqaaRun } from './sqaa-types.ts';

/** Delegated backend, plus the session snapshot and diff so only lines changed during the session report issues. */
export const A3S_ALLOW_CHANGED_LINES_ANALYSIS_FLAG = 'a3s-allow-changed-lines-analysis';
/** Delegated backend, plus the sync of the project's file sources as analysis context. */
export const A3S_ALLOW_LOCAL_CONTEXT_FLAG = 'a3s-allow-local-context';

export interface SqaaBackendRunOptions {
  console: Console;
  silent: boolean;
  sessionId?: string;
}

export interface SqaaAnalysisBackend {
  run(prepared: PreparedSqaaRun, options: SqaaBackendRunOptions): Promise<RunTally>;
}

export async function resolveSqaaBackend(
  ctx: CommandInvocationContext,
  connection: SonarConnection,
): Promise<SqaaAnalysisBackend> {
  if (!isSonarQubeCloud(connection.auth.serverUrl) || isContextAugmentationSkipped()) {
    return sqaaDirectBackend;
  }
  const binaryPath = resolveContextAugmentationBinaryPath();
  if (!binaryPath) return sqaaDirectBackend;
  const sendSessionDiff = await ctx.isFeatureFlagEnabled(A3S_ALLOW_CHANGED_LINES_ANALYSIS_FLAG);
  const syncFileSources = await ctx.isFeatureFlagEnabled(A3S_ALLOW_LOCAL_CONTEXT_FLAG);
  if (!sendSessionDiff && !syncFileSources) return sqaaDirectBackend;
  const organizationId = await resolveOrganizationUuidV4(connection.auth);
  if (!organizationId) {
    logger.debug('Vortex analysis runs in the CLI: the organization UUID is unresolved');
    return sqaaDirectBackend;
  }
  return new SqaaDelegatedBackend(binaryPath, { organizationId, syncFileSources, sendSessionDiff });
}
