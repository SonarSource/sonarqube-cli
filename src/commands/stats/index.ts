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

import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { queryStatsSummary } from '@/core/stats/stats-queries.ts';
import { isDoNotTrackRequested } from '@/core/telemetry/enabled.ts';

import { resolveStatsEntitlement } from './entitlement.ts';
import { renderTextSummary } from './text-report.ts';
import { buildStatsViewModel, STATS_WINDOW } from './view-model.ts';

export interface StatsOptions {
  json?: boolean;
  full?: boolean;
}

const DO_NOT_TRACK_DISCLAIMER =
  'DO_NOT_TRACK is set, sonar stats is unaffected: this data never leaves your machine.';

export async function stats(options: StatsOptions, ctx: CommandInvocationContext): Promise<void> {
  const summary = queryStatsSummary(STATS_WINDOW.since);
  if (isDoNotTrackRequested()) {
    ctx.console.info(DO_NOT_TRACK_DISCLAIMER, options.json ? 'stderr' : undefined);
  }
  const viewModel = await buildStatsViewModel(summary, () => resolveStatsEntitlement(ctx));

  if (options.json) {
    ctx.console.print(JSON.stringify(viewModel, null, 2));
    return;
  }

  renderTextSummary(viewModel, ctx.console, { full: options.full });
}
