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

// The in-process analysis backend: the CLI itself sends the files to the Vortex analysis endpoint.

import { getSqaaRetry503BaseDelayMs } from '@/core/config-constants.ts';
import type { SonarConnection } from '@/core/server/connection.ts';
import type { Console } from '@/core/ui/console.ts';

import type { RunTally } from './sqaa-analysis.ts';
import { mergeTallies, runAnalyses } from './sqaa-analysis.ts';
import { fetchWithRetry, MAX_503_RETRIES, readSqaaFileContent } from './sqaa-api.ts';
import type { SqaaAnalysisBackend } from './sqaa-backend.ts';
import type { SqaaDeepWireDepth } from './sqaa-depth.ts';
import { isGlobalSqaaError } from './sqaa-errors.ts';
import { soleFile, type SqaaPath, withDisplayFilePath } from './sqaa-paths.ts';
import { SqaaProgress } from './sqaa-progress.ts';
import type { SqaaProjectFiles } from './sqaa-types.ts';
import type { SqaaAnalysisDepth } from './sqaa-wire-types.ts';

export const sqaaDirectBackend: SqaaAnalysisBackend = {
  async run(prepared, options) {
    const { connection, files, branch, wireDepth, displayDepth, mode } = prepared;
    if (mode === 'single-file' || mode === 'edited-file') {
      const { projectKey, file: path } = soleFile(files);
      const content = readSqaaFileContent(path.absolutePath);
      const progress = new SqaaProgress({
        files: [path.displayPath],
        console: options.console,
        silent: options.silent,
      });
      return await fetchSingleFileTally(
        connection,
        projectKey,
        path,
        content,
        branch,
        wireDepth,
        (attempt) =>
          progress.retryingChunk(
            0,
            attempt,
            MAX_503_RETRIES,
            getSqaaRetry503BaseDelayMs() * 2 ** (attempt - 1),
          ),
      ).finally(() => {
        progress.finish();
      });
    }
    return await runSqaaGroups(files.projects, connection, {
      branch,
      wireDepth,
      displayDepth,
      console: options.console,
      silent: options.silent,
    });
  },
};

export async function runSqaaGroups(
  projects: SqaaProjectFiles[],
  connection: SonarConnection,
  run: {
    branch: string | undefined;
    wireDepth: SqaaDeepWireDepth | undefined;
    displayDepth: SqaaAnalysisDepth;
    console: Console;
    silent: boolean;
    isTTY?: boolean;
  },
): Promise<RunTally> {
  const tallies: RunTally[] = [];
  for (const [index, { projectKey, files, branch }] of projects.entries()) {
    const progress = new SqaaProgress({
      files: files.map((file) => file.displayPath),
      project: { key: projectKey, index: index + 1, total: projects.length },
      isTTY: run.isTTY,
      silent: run.silent,
      console: run.console,
    });
    const tally = await runAnalyses({
      paths: files,
      connection,
      projectKey,
      branch: branch ?? run.branch,
      progress,
      analysisDepth: run.wireDepth,
      displayAnalysisDepth: run.displayDepth,
    });
    progress.finish();
    tallies.push(tally);
    if (tally.globalError) break;
  }
  return mergeTallies(tallies);
}

async function fetchSingleFileTally(
  connection: SonarConnection,
  projectKey: string,
  path: SqaaPath,
  fileContent: string,
  branch?: string,
  wireDepth?: SqaaDeepWireDepth,
  onRetry?: (attempt: number) => Promise<void>,
): Promise<RunTally> {
  try {
    const response = await fetchWithRetry(
      connection,
      projectKey,
      { path: path.serverPath, content: fileContent },
      branch,
      { analysisDepth: wireDepth, onRetry },
    );
    const issues = withDisplayFilePath(response.issues, path.displayPath);
    return {
      allResults: [
        { file: path.absolutePath, filePath: path.displayPath, issues, errors: response.errors },
      ],
      totalIssues: issues.length,
      totalErrors: response.errors?.length ?? 0,
      totalFailures: 0,
    };
  } catch (err) {
    const error = err as Error;
    return {
      allResults: [{ file: path.absolutePath, filePath: path.displayPath, failure: error }],
      totalIssues: 0,
      totalErrors: 0,
      totalFailures: 1,
      ...(isGlobalSqaaError(error) ? { globalError: error } : {}),
    };
  }
}
