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

// Test helpers for the versioned `analyze` contract between the CLI and the process that hosts the Vortex analysis.

import { readCagInvocations } from './cag-helpers';
import type { TestHarness } from './index';

/** The `analyze` requests the CLI wrote to the analyzer process's stdin. */
export function readSqaaAnalyzeRequests(harness: TestHarness): Array<Record<string, unknown>> {
  return readCagInvocations(harness)
    .filter((invocation) => invocation.argv[0] === 'a3s' && invocation.argv[1] === 'analyze')
    .map((invocation) => JSON.parse(invocation.stdin ?? '') as Record<string, unknown>);
}

export interface SqaaAnalyzedFileConfig {
  path: string;
  issues?: Array<{ rule: string; message: string; startLine: number }>;
  failure?: { code: string; message: string };
}

/** A version 1 `analyze` response document, with issues shaped like the Vortex analysis endpoint's. */
export function sqaaAnalyzeResponse(
  files: SqaaAnalyzedFileConfig[],
  globalError?: { code: string; message: string },
): string {
  return JSON.stringify({
    version: 1,
    files: files.map(({ path, issues = [], failure }) => ({
      path,
      issues: issues.map(({ rule, message, startLine }) => ({
        rule,
        message,
        filePath: path,
        textRange: { startLine, endLine: startLine, startOffset: 0, endOffset: 0 },
      })),
      errors: null,
      ...(failure ? { failure } : {}),
      sessionDiff: 'none',
    })),
    ...(globalError ? { globalError } : {}),
  });
}
