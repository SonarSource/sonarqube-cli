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

import { existsSync } from 'node:fs';

import {
  SQAA_HOOK_TELEMETRY_EXIT_CODE,
  type SqaaTelemetryCallerCommand,
} from '@/commands/analyze/sqaa-analysis-telemetry.ts';
import { makeReport } from '@/commands/analyze/sqaa-display-json.ts';
import { buildSqaaRunReport, runSqaaAnalysis } from '@/commands/analyze/sqaa-run.ts';
import type { AnalyzeSqaaOptions } from '@/commands/analyze/sqaa-types.ts';
import type { RecordedConnection } from '@/core/auth/recorded-connection.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import logger from '@/core/observability/logger.ts';
import type { SonarConnection } from '@/core/server/connection.ts';
import { SqaaForbiddenError } from '@/core/server/errors.ts';

import {
  formatSqaaIssuesForHook,
  formatSqaaJsonReportForHook,
} from './format-sqaa-hook-context.ts';
import { takeOtherConnectionNotice } from './other-connection-hook-notice.ts';

type EditedFileResult =
  | { kind: 'context'; context: string }
  | { kind: 'notice'; message: string }
  | { kind: 'forbidden'; connection: SonarConnection };

function otherConnectionResult(
  recorded: RecordedConnection | undefined,
  connection: SonarConnection,
): EditedFileResult | null {
  const message = recorded && takeOtherConnectionNotice(recorded, connection.auth);
  return message ? { kind: 'notice', message } : null;
}

function runEditedSqaaAnalysis(
  target: Pick<AnalyzeSqaaOptions, 'editedFile' | 'editedFiles'>,
  connection: SonarConnection,
  ctx: CommandInvocationContext,
  callerCommand: SqaaTelemetryCallerCommand,
  sessionId: string | undefined,
) {
  // `format` in the options too: it is what skips the large change set confirmation.
  return runSqaaAnalysis({ ...target, forcedDepth: 'STANDARD', format: 'json' }, connection, {
    requireProject: false,
    silentSkip: true,
    noteFocusedProject: false,
    onExecutionError: 'record-and-skip',
    ctx,
    telemetryCallerCommand: callerCommand,
    telemetryProcessExitCode: SQAA_HOOK_TELEMETRY_EXIT_CODE,
    sessionId,
    console: ctx.console,
    format: 'json',
  });
}

export async function analyzeEditedSqaaFile(
  filePath: string,
  ctx: CommandInvocationContext,
  callerCommand: SqaaTelemetryCallerCommand,
  sessionId: string | undefined,
): Promise<EditedFileResult | null> {
  if (!existsSync(filePath)) return null;
  const connection = await ctx.resolveConnection();
  if (!connection) return null;
  const run = await runEditedSqaaAnalysis(
    { editedFile: filePath },
    connection,
    ctx,
    callerCommand,
    sessionId,
  );
  if (!run) return null;
  const { prepared, tally } = run;
  if (prepared.files.displayPaths.length === 0) {
    return otherConnectionResult(prepared.otherConnection, connection);
  }
  if (tally.globalError instanceof SqaaForbiddenError) return { kind: 'forbidden', connection };
  const result = tally.allResults.at(0);
  // A run that threw is recorded without any file result.
  if (!result) return null;
  if ('failure' in result) {
    logger.debug(`PostToolUse SQAA analysis failed: ${result.failure.message}`);
    return null;
  }
  try {
    return {
      kind: 'context',
      context: formatSqaaIssuesForHook(result.issues, result.errors, result.filePath),
    };
  } catch (err) {
    logger.debug(`PostToolUse SQAA hook output failed: ${(err as Error).message}`);
    return null;
  }
}

/** Reports only the files that were analyzed, so a failure stays as silent as for a single file. */
export async function analyzeEditedSqaaFiles(
  filePaths: string[],
  ctx: CommandInvocationContext,
  callerCommand: SqaaTelemetryCallerCommand,
  sessionId: string | undefined,
): Promise<EditedFileResult | null> {
  const connection = await ctx.resolveConnection();
  if (!connection) return null;
  const run = await runEditedSqaaAnalysis(
    { editedFiles: filePaths },
    connection,
    ctx,
    callerCommand,
    sessionId,
  );
  if (!run) return null;
  const { prepared, tally } = run;
  if (prepared.files.displayPaths.length === 0) {
    return otherConnectionResult(prepared.otherConnection, connection);
  }
  if (tally.globalError instanceof SqaaForbiddenError) return { kind: 'forbidden', connection };
  const report = buildSqaaRunReport(prepared, tally);
  if (report.files.length === 0) {
    const reason = report.failures.at(0)?.message ?? tally.globalError?.message ?? 'no result';
    logger.debug(`PostToolUse SQAA analysis failed: ${reason}`);
    return null;
  }
  const context = formatSqaaJsonReportForHook(
    makeReport(report.files, [], [], report.analysisDepth),
  );
  return context === null ? null : { kind: 'context', context };
}
