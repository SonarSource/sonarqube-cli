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

import { describe, expect, it } from 'bun:test';

import type { SqaaJsonReport } from '@/commands/analyze/sqaa-display-json.ts';
import {
  formatSqaaIssuesForHook,
  formatSqaaJsonReportForHook,
} from '@/commands/hook/format-sqaa-hook-context.ts';

function emptyReport(overrides: Partial<SqaaJsonReport> = {}): SqaaJsonReport {
  return {
    files: [],
    ignored: [],
    failures: [],
    skipped: [],
    summary: { totalIssues: 0, totalErrors: 0, totalFailures: 0, totalSkipped: 0 },
    analysisDepth: 'STANDARD',
    ...overrides,
  };
}

describe('formatSqaaJsonReportForHook', () => {
  it('returns null for an empty change set', () => {
    expect(formatSqaaJsonReportForHook(emptyReport())).toBeNull();
  });

  it('surfaces skipped files when analysis did not complete any file', () => {
    expect(
      formatSqaaJsonReportForHook(
        emptyReport({
          skipped: ['src/a.ts', 'src/b.ts'],
          summary: { totalIssues: 0, totalErrors: 0, totalFailures: 0, totalSkipped: 2 },
        }),
      ),
    ).toBe('Skipped 2 file(s) (analysis not completed).');
  });

  it('surfaces per-file analysis errors when totalIssues is zero', () => {
    const text = formatSqaaJsonReportForHook(
      emptyReport({
        files: [
          {
            path: 'src/foo.ts',
            issues: [],
            errors: [{ code: 'FILE_NOT_FOUND', message: 'File not indexed' }],
          },
        ],
        summary: { totalIssues: 0, totalErrors: 1, totalFailures: 0, totalSkipped: 0 },
      }),
    );

    expect(text).not.toContain('no issues found');
    expect(text).toContain('src/foo.ts');
    expect(text).toContain('FILE_NOT_FOUND');
    expect(text).toContain('File not indexed');
  });

  it('surfaces ignored-only change sets without claiming no issues found', () => {
    const text = formatSqaaJsonReportForHook(
      emptyReport({
        ignored: [{ path: 'image.png', reason: 'binary' }],
      }),
    );

    expect(text).not.toContain('no issues found');
    expect(text).toContain('excluded (binary, oversized, or outside the repository or project)');
    expect(text).toContain('image.png');
    expect(text).toContain('binary');
  });

  it('appends excluded files when analysis completed with no issues', () => {
    const text = formatSqaaJsonReportForHook(
      emptyReport({
        files: [{ path: 'src/a.ts', issues: [], errors: null }],
        ignored: [{ path: 'large.bin', reason: 'oversized' }],
      }),
    );

    expect(text).toContain('No issues found');
    expect(text).toContain('Excluded 1 file(s)');
    expect(text).toContain('large.bin');
    expect(text).toContain('oversized');
  });

  it('lists change-set failures under the Vortex heading', () => {
    const text = formatSqaaJsonReportForHook(
      emptyReport({
        failures: [{ path: 'src/broken.ts', message: 'analysis crashed' }],
        summary: { totalIssues: 0, totalErrors: 0, totalFailures: 1, totalSkipped: 0 },
      }),
    );

    expect(text).toContain('Vortex analysis failures:');
    expect(text).toContain('✗  src/broken.ts: analysis crashed');
  });

  it('lists skipped files alongside analyzed content', () => {
    // A file with an error makes the report "analyzed content", so formatting
    // reaches the skipped block instead of the no-analyzed-content early return.
    const text = formatSqaaJsonReportForHook(
      emptyReport({
        files: [
          {
            path: 'src/analyzed.ts',
            issues: [],
            errors: [{ code: 'PARSE_ERROR', message: 'could not parse' }],
          },
        ],
        skipped: ['src/skipped.ts'],
        summary: { totalIssues: 0, totalErrors: 1, totalFailures: 0, totalSkipped: 1 },
      }),
    );

    expect(text).toContain('[SKIPPED]');
    expect(text).toContain('src/skipped.ts');
  });

  it.each([
    ['SERVICE_CALL_ERROR', true],
    ['PARSE_ERROR', false],
  ])('warns that the result is not clean only on a service failure (%s)', (code, warns) => {
    const errors = [{ code, message: 'boom' }];
    const report: SqaaJsonReport = {
      analysisDepth: 'STANDARD',
      files: [{ path: 'a.ts', issues: [], errors }],
      ignored: [],
      failures: [],
      skipped: [],
      summary: { totalIssues: 0, totalFailures: 0, totalErrors: 1, totalSkipped: 0 },
    };

    for (const text of [
      formatSqaaJsonReportForHook(report),
      formatSqaaIssuesForHook([], errors, 'a.ts'),
    ]) {
      expect(text?.includes('Do not treat this as a clean result')).toBe(warns);
    }
  });

  it('omits clean and ignored files while preserving the full analyzed-file count when findingsOnly is set', () => {
    const text = formatSqaaJsonReportForHook(
      emptyReport({
        analysisDepth: 'DEEP',
        ignored: [{ path: 'ignore.ts', reason: 'outside-project' }],
        files: [
          {
            path: 'src/bad.ts',
            issues: [
              {
                id: 'issue-1',
                rule: 'typescript:S2688',
                message: 'Use Number.isNaN.',
                textRange: { startLine: 2, endLine: 2, startOffset: 0, endOffset: 10 },
              },
            ],
            errors: null,
          },
          { path: 'src/clean.ts', issues: [], errors: null },
        ],
        summary: { totalIssues: 1, totalErrors: 0, totalFailures: 0, totalSkipped: 0 },
      }),
      { findingsOnly: true },
    );

    expect(text).toContain('src/bad.ts');
    expect(text).not.toContain('src/clean.ts');
    expect(text).not.toContain('ignore.ts');
    expect(text).toContain('2 files analyzed · 1 with issues · 1 issue found');
  });
});
