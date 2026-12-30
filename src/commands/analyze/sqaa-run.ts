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

import { relative } from 'node:path';

import logger from '@/core/observability/logger.ts';
import { timed } from '@/core/observability/timed.ts';
import type { SonarConnection } from '@/core/server/connection.ts';
import { SqaaForbiddenError } from '@/core/server/errors.ts';
import { vortexUnavailableCommandMessage } from '@/core/vortex/availability-messages.ts';
import { recheckVortexEntitlement } from '@/core/vortex/entitlement.ts';

import type { RunTally } from './sqaa-analysis.ts';
import { hasServiceFailure, mergeTallies } from './sqaa-analysis.ts';
import { recordSqaaAnalysisTelemetry } from './sqaa-analysis-telemetry.ts';
import { resolveSqaaBackend } from './sqaa-backend.ts';
import { resolveSqaaBranch } from './sqaa-changeset.ts';
import { prepareSqaaRun } from './sqaa-context.ts';
import {
  buildJsonReport,
  displaySqaaResults,
  ignoredReportPath,
  printSingleFileTextFailure,
  printSqaaTextReport,
  printVortexUnavailable,
  type SqaaJsonReport,
} from './sqaa-display.ts';
import { resolveSqaaCommandExitCode } from './sqaa-exit-code.ts';
import { soleFile } from './sqaa-paths.ts';
import type { AnalyzeSqaaOptions, PreparedSqaaRun, SqaaPreparedRunOptions } from './sqaa-types.ts';

export async function enrichForbiddenGlobalError(
  report: SqaaJsonReport,
  connection: SonarConnection,
): Promise<void> {
  if (report.globalError?.kind !== 'forbidden') return;
  const status = await recheckVortexEntitlement(connection);
  report.globalError = {
    ...report.globalError,
    message: vortexUnavailableCommandMessage(status),
  };
}

export async function runSqaaAnalysis(
  options: AnalyzeSqaaOptions,
  connection: SonarConnection,
  runOptions: SqaaPreparedRunOptions,
): Promise<{ prepared: PreparedSqaaRun; tally: RunTally; durationMs: number } | null> {
  const prepared = await prepareSqaaRun(options, connection, runOptions.console, runOptions);
  if (!prepared) return null;
  if (prepared.files.displayPaths.length === 0)
    return { prepared, tally: mergeTallies([]), durationMs: 0 };
  const start = performance.now();
  let completed: { tally: RunTally; durationMs: number } | undefined;
  try {
    completed = await executeSqaaRun(prepared, runOptions);
  } catch (err) {
    if (runOptions.onExecutionError !== 'record-and-skip') throw err;
    logger.debug(`Vortex analysis failed: ${(err as Error).message}`);
  }
  const { tally, durationMs } = completed ?? {
    tally: { allResults: [], totalIssues: 0, totalErrors: 0, totalFailures: 1 },
    durationMs: Math.round(performance.now() - start),
  };
  if (runOptions.telemetryCallerCommand) {
    recordSqaaAnalysisTelemetry(
      runOptions.ctx,
      prepared.connection.auth,
      runOptions.telemetryCallerCommand,
      tally,
      durationMs,
      runOptions.telemetryProcessExitCode ??
        resolveSqaaCommandExitCode(
          tally.totalIssues,
          tally.totalFailures,
          tally.globalError !== undefined,
          hasServiceFailure(tally.allResults),
        ),
    );
  }
  return completed ? { prepared, tally, durationMs } : null;
}

/** Edited files can sit in different repositories, so each project gets the branch of its own. */
async function withEditedFileBranches(prepared: PreparedSqaaRun): Promise<PreparedSqaaRun> {
  const { files, mode } = prepared;
  if (mode === 'edited-file') {
    const branch = await resolveSqaaBranch(undefined, soleFile(files).file.absolutePath);
    return { ...prepared, branch };
  }
  if (mode !== 'edited-files') return prepared;
  const projects = await Promise.all(
    files.projects.map(async (project) => ({
      ...project,
      branch: await resolveSqaaBranch(undefined, project.files[0].absolutePath),
    })),
  );
  return { ...prepared, files: { ...files, projects } };
}

async function executeSqaaRun(
  prepared: PreparedSqaaRun,
  options: SqaaPreparedRunOptions,
): Promise<{ tally: RunTally; durationMs: number }> {
  const run = await withEditedFileBranches(prepared);
  const backend = await resolveSqaaBackend(options.ctx, run.connection);
  const { result: tally, durationMs } = await timed(() =>
    backend.run(run, {
      console: options.console,
      silent: options.format === 'json',
      sessionId: options.sessionId,
    }),
  );
  return { tally, durationMs };
}

export function buildSqaaRunReport(prepared: PreparedSqaaRun, tally: RunTally): SqaaJsonReport {
  return buildJsonReport(
    tally,
    prepared.ignored,
    prepared.files.displayPaths,
    prepared.displayBase,
    prepared.displayDepth,
    prepared.files.displayProjects,
  );
}

export async function presentSqaaRun(
  prepared: PreparedSqaaRun,
  tally: RunTally,
  options: SqaaPreparedRunOptions,
): Promise<void> {
  const { connection, files, displayDepth } = prepared;
  const { console } = options;
  if (options.format === 'json') {
    const report = buildSqaaRunReport(prepared, tally);
    await enrichForbiddenGlobalError(report, connection);
    console.print(JSON.stringify(report, null, 2));
    return;
  }
  if (tally.globalError instanceof SqaaForbiddenError) {
    printVortexUnavailable(await recheckVortexEntitlement(connection), console);
    if (prepared.mode === 'single-file') return;
  }
  if (prepared.mode === 'single-file') {
    const result = tally.allResults[0];
    if ('failure' in result)
      printSingleFileTextFailure(result.filePath, result.failure, console, displayDepth);
    else displaySqaaResults(result.issues, result.errors, result.filePath, console, displayDepth);
    return;
  }
  printSqaaTextReport(
    {
      tally,
      allPaths: files.displayPaths,
      ignored: prepared.ignored.map((file) => ({
        path: ignoredReportPath(file.path, prepared.displayBase),
        reason: file.reason,
      })),
      projects: files.displayProjects,
      repoRootFromCwd: prepared.repoRoot ? relative(process.cwd(), prepared.repoRoot) : undefined,
      analysisDepth: displayDepth,
    },
    console,
  );
}
