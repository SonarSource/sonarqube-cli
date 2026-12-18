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

// Analysis backend that delegates each project's files to the analyzer process's `analyze`, which calls
// the Vortex analysis endpoint itself and answers with one structured document.

import { CommandFailedError } from '@/core/commands/command-error.ts';
import logger from '@/core/observability/logger.ts';
import { ServiceUnavailableError, SqaaForbiddenError } from '@/core/server/errors.ts';

import type { FileResult, RunTally } from './sqaa-analysis.ts';
import { mergeTallies, tallyResults } from './sqaa-analysis.ts';
import { runSqaaAnalyze } from './sqaa-analyzer-process.ts';
import type { SqaaAnalysisBackend, SqaaBackendRunOptions } from './sqaa-backend.ts';
import type { SqaaInvocationMode } from './sqaa-depth.ts';
import { sqaaDirectBackend } from './sqaa-direct-backend.ts';
import { sqaaCommandFailedError } from './sqaa-errors.ts';
import { type SqaaPath, withDisplayFilePath } from './sqaa-paths.ts';
import { SqaaProgress } from './sqaa-progress.ts';
import type { PreparedSqaaRun, SqaaProjectFiles } from './sqaa-types.ts';
import type { SqaaAnalysisDepth, SqaaIssue } from './sqaa-wire-types.ts';

const SQAA_ANALYZE_CONTRACT_VERSION = 1;

interface SqaaAnalyzeRequest {
  version: number;
  projectKey: string;
  projectRoot: string;
  organizationId: string;
  branchName?: string;
  analysisDepth: SqaaAnalysisDepth;
  syncFileSources: boolean;
  session?: { id: string };
  files: Array<{ absolutePath: string; path: string }>;
}

interface SqaaCodedMessage {
  code: string;
  message: string;
}

interface SqaaAnalyzedFile {
  path: string;
  issues: SqaaIssue[];
  errors?: Array<{ code: string; message: string }> | null;
  failure?: SqaaCodedMessage;
}

interface SqaaAnalyzeResponse {
  version: number;
  files: SqaaAnalyzedFile[];
  globalError?: SqaaCodedMessage;
}

export interface SqaaDelegatedBackendConfig {
  organizationId: string;
  syncFileSources: boolean;
  sendSessionDiff: boolean;
}

export class SqaaDelegatedBackend implements SqaaAnalysisBackend {
  constructor(
    private readonly binaryPath: string,
    private readonly config: SqaaDelegatedBackendConfig,
  ) {}

  async run(prepared: PreparedSqaaRun, options: SqaaBackendRunOptions): Promise<RunTally> {
    const { projects } = prepared.files;
    const tallies: RunTally[] = [];
    for (const [index, group] of projects.entries()) {
      const progress = new SqaaProgress({
        files: group.files.map((file) => file.displayPath),
        project: { key: group.projectKey, index: index + 1, total: projects.length },
        silent: options.silent,
        console: options.console,
      });
      progress.start();
      let outcome: SqaaAnalyzeOutcome;
      try {
        outcome = await this.analyze(prepared, group, options.sessionId);
      } finally {
        progress.finish();
      }
      if (outcome.kind === 'timed-out') {
        tallies.push(failedTally(group.files, sqaaCommandFailedError(outcome.message)));
        continue;
      }
      if (outcome.kind === 'unusable') {
        // The analyzer process reached no Hub here, so the CLI analyzing the group itself bills it once.
        tallies.push(await sqaaDirectBackend.run(onlyGroup(prepared, group), options));
        continue;
      }
      tallies.push(toRunTally(outcome.response, group.files, prepared.mode));
      if (outcome.response.globalError) break;
    }
    return mergeTallies(tallies);
  }

  private async analyze(
    prepared: PreparedSqaaRun,
    group: SqaaProjectFiles,
    sessionId: string | undefined,
  ): Promise<SqaaAnalyzeOutcome> {
    const { auth } = prepared.connection;
    const request: SqaaAnalyzeRequest = {
      version: SQAA_ANALYZE_CONTRACT_VERSION,
      projectKey: group.projectKey,
      projectRoot: group.projectRoot,
      organizationId: this.config.organizationId,
      ...(prepared.branch ? { branchName: prepared.branch } : {}),
      analysisDepth: prepared.displayDepth,
      syncFileSources: this.config.syncFileSources,
      ...(this.config.sendSessionDiff && sessionId ? { session: { id: sessionId } } : {}),
      files: group.files.map((file) => ({
        absolutePath: file.absolutePath,
        path: file.serverPath,
      })),
    };
    const result = await runSqaaAnalyze({
      binaryPath: this.binaryPath,
      request: JSON.stringify(request),
      context: {
        organization: auth.orgKey,
        organizationId: this.config.organizationId,
        projectKey: group.projectKey,
        serverUrl: auth.serverUrl,
        token: auth.token,
        workspaceDir: group.projectRoot,
      },
    });
    const response = parseSqaaAnalyzeResponse(result.stdout);
    if (response) return { kind: 'answered', response };
    if (result.timedOut) {
      return { kind: 'timed-out', message: result.failureMessage ?? 'Vortex analysis timed out.' };
    }
    logger.debug(
      `Vortex analysis falls back to the CLI: the analyzer process gave no usable document (${result.failureMessage ?? 'invalid output'})`,
      result.stderr,
    );
    return { kind: 'unusable' };
  }
}

type SqaaAnalyzeOutcome =
  | { kind: 'answered'; response: SqaaAnalyzeResponse }
  | { kind: 'timed-out'; message: string }
  | { kind: 'unusable' };

function failedTally(paths: SqaaPath[], failure: Error): RunTally {
  const allResults = paths.map((path) => failureOf(path, failure));
  const tally: RunTally = { allResults, totalIssues: 0, totalErrors: 0, totalFailures: 0 };
  tallyResults(allResults, tally);
  return tally;
}

function onlyGroup(prepared: PreparedSqaaRun, group: SqaaProjectFiles): PreparedSqaaRun {
  return { ...prepared, files: { ...prepared.files, projects: [group] } };
}

/** Mirrors the Hub backend: a run-level error skips the files it left unanalyzed, except the only file of a single-file run. */
function toRunTally(
  response: SqaaAnalyzeResponse,
  paths: SqaaPath[],
  mode: SqaaInvocationMode,
): RunTally {
  const fileByServerPath = new Map(response.files.map((file) => [file.path, file]));
  const globalError = response.globalError && toGlobalError(response.globalError);
  const singleFile = mode === 'single-file' || mode === 'edited-file';
  const allResults: FileResult[] = [];
  for (const path of paths) {
    const file = fileByServerPath.get(path.serverPath);
    if (file) {
      allResults.push(toFileResult(path, file));
    } else if (globalError) {
      if (singleFile) allResults.push(failureOf(path, globalError));
    } else {
      const message = response.globalError?.message ?? 'No result was returned for this file.';
      allResults.push(failureOf(path, sqaaCommandFailedError(message)));
    }
  }
  const tally: RunTally = { allResults, totalIssues: 0, totalErrors: 0, totalFailures: 0 };
  tallyResults(allResults, tally);
  return globalError ? { ...tally, globalError } : tally;
}

/** Only the run-level errors the presenters render (see `globalSqaaErrorKind`); others become file failures. */
function toGlobalError({ code, message }: SqaaCodedMessage): Error | undefined {
  switch (code) {
    case 'forbidden':
      return new SqaaForbiddenError();
    case 'service_unavailable':
      return new CommandFailedError(message, { cause: new ServiceUnavailableError() });
    default:
      return undefined;
  }
}

function toFileResult(path: SqaaPath, file: SqaaAnalyzedFile): FileResult {
  if (file.failure) return failureOf(path, sqaaCommandFailedError(file.failure.message));
  return {
    file: path.absolutePath,
    filePath: path.displayPath,
    issues: withDisplayFilePath(file.issues, path.displayPath),
    errors: file.errors,
  };
}

function failureOf(path: SqaaPath, failure: Error): FileResult {
  return { file: path.absolutePath, filePath: path.displayPath, failure };
}

function parseSqaaAnalyzeResponse(stdout: string): SqaaAnalyzeResponse | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  return isSqaaAnalyzeResponse(parsed) ? parsed : null;
}

function isSqaaAnalyzeResponse(value: unknown): value is SqaaAnalyzeResponse {
  if (!isRecord(value) || value.version !== SQAA_ANALYZE_CONTRACT_VERSION) return false;
  if (value.globalError !== undefined && !isCodedMessage(value.globalError)) return false;
  return Array.isArray(value.files) && value.files.every(isSqaaAnalyzedFile);
}

function isSqaaAnalyzedFile(value: unknown): value is SqaaAnalyzedFile {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    Array.isArray(value.issues) &&
    (value.errors === undefined || value.errors === null || Array.isArray(value.errors)) &&
    (value.failure === undefined || isCodedMessage(value.failure))
  );
}

function isCodedMessage(value: unknown): value is SqaaCodedMessage {
  return isRecord(value) && typeof value.code === 'string' && typeof value.message === 'string';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
