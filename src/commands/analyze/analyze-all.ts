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

import { scanAndEmitSecrets } from '@/commands/analyze/secrets-analysis-telemetry.ts';
import { SQAA_ANALYZE_CALLER_COMMAND } from '@/commands/analyze/sqaa-analysis-telemetry.ts';
import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import type { CommandAuthenticatedInvocationContext } from '@/core/commands/invocation-context.ts';
import { EXIT_CODE_SECRETS_FOUND, SECRETS_CALLER_COMMANDS } from '@/core/config-constants.ts';
import { resolveSecretsBinaryPath } from '@/core/host/install/secrets.ts';
import type { Console } from '@/core/ui/console.ts';

import type { SecretsJsonIssue } from './secrets.ts';
import { analyzeSecrets, parseSecretsJson, runSecretsBinary } from './secrets.ts';
import type { OutputFormat } from './sqaa.ts';
import { analyzeSqaa, assertNoStagedWithBase, buildSqaaJsonReport } from './sqaa.ts';
import { hasServiceFailure } from './sqaa-analysis.ts';
import { resolveChangeSet } from './sqaa-changeset.ts';
import { makeReport, type SqaaJsonReport } from './sqaa-display.ts';
import { applyExitCode } from './sqaa-exit-code.ts';
import { resolveSqaaFileArgs } from './sqaa-file-arg.ts';
import { enrichForbiddenGlobalError } from './sqaa-run.ts';

const SECRETS_SCAN_FAILURE_EXIT_CODE = 1;

export interface AnalyzeAllOptions {
  file?: string[];
  staged?: boolean;
  base?: string;
  project?: string;
  force?: boolean;
  format?: OutputFormat;
  depth?: string;
}

interface SecretsReport {
  issues: SecretsJsonIssue[];
  summary: { totalIssues: number };
  warnings?: string[];
  error?: string;
}

function secretsReport(
  issues: SecretsJsonIssue[],
  warnings?: string[],
  error?: string,
): SecretsReport {
  const report: SecretsReport = { issues, summary: { totalIssues: issues.length } };
  if (warnings?.length) report.warnings = warnings;
  if (error !== undefined) report.error = error;
  return report;
}

function printCombinedReport(
  secrets: SecretsReport | null,
  agentic: SqaaJsonReport | null,
  console: Console,
): void {
  console.print(
    JSON.stringify(
      { secrets, agentic, messages: console.getMessagesForFormattedOutput() },
      null,
      2,
    ),
  );
}

/**
 * Run all available analyses sequentially: secrets scan first, then agentic analysis.
 * Fail-fast: if secrets fails the agentic step is skipped.
 *
 * In json mode, outputs a single combined JSON report including any informational messages.
 * In text mode, each analysis prints its own output sequentially.
 */
export async function analyzeAll(
  options: AnalyzeAllOptions,
  ctx: CommandAuthenticatedInvocationContext,
): Promise<void> {
  assertNoStagedWithBase(options);
  const { console } = ctx;
  if (options.format === 'json') {
    return analyzeAllJson(options, ctx);
  }

  const { file: rawFiles, staged, base, project, force, format, depth } = options;

  if (rawFiles?.length) {
    const entries = resolveSqaaFileArgs(rawFiles);
    const paths = entries.map((e) => e.absolutePath);
    await analyzeSecrets(
      { paths, telemetryCallerCommand: SECRETS_CALLER_COMMANDS.analyze, invokedBy: 'analyze' },
      ctx,
    );
    await analyzeSqaa({ file: paths, project, force, format, depth }, ctx, {
      requireProject: false,
      telemetryCallerCommand: SQAA_ANALYZE_CALLER_COMMAND,
    });
    return;
  }

  const changeSet = await resolveChangeSet(process.cwd(), { staged, base });

  if (changeSet.files.length === 0) {
    console.blank();
    console.text(
      'SonarQube Analysis: no files in the change set to analyze. ' +
        'Untracked files are included by default; if you expected files here, check your git status.',
    );
    return;
  }

  await analyzeSecrets(
    {
      paths: changeSet.files,
      telemetryCallerCommand: SECRETS_CALLER_COMMANDS.analyze,
      invokedBy: 'analyze',
    },
    ctx,
  );
  // analyzeSqaa resolves the change set again internally. The two resolutions may
  // cover slightly different sets if the working tree changes between calls — this
  // is acceptable since the analyses are independent and best-effort.
  // requireProject: false → bare `analyze` skips agentic gracefully when unconfigured.
  await analyzeSqaa({ staged, base, project, force, format, depth }, ctx, {
    requireProject: false,
    telemetryCallerCommand: SQAA_ANALYZE_CALLER_COMMAND,
  });
}

async function analyzeAllJson(
  options: AnalyzeAllOptions,
  ctx: CommandAuthenticatedInvocationContext,
): Promise<void> {
  const { auth, console } = ctx;
  console.setFormattedOutputMode(true);
  try {
    const { file: rawFiles, staged, base } = options;

    if (rawFiles?.length) {
      const entries = resolveSqaaFileArgs(rawFiles);
      await runSecretsAndAgentic(
        entries.map((e) => e.absolutePath),
        options,
        auth,
        ctx,
      );
      return;
    }

    const changeSet = await resolveChangeSet(process.cwd(), { staged, base });

    if (changeSet.files.length === 0) {
      printCombinedReport(secretsReport([]), makeReport([], [], changeSet.ignored), console);
      return;
    }

    await runSecretsAndAgentic(changeSet.files, options, auth, ctx);
  } finally {
    console.setFormattedOutputMode(false);
  }
}

async function runSecretsAndAgentic(
  files: string[],
  options: AnalyzeAllOptions,
  auth: ResolvedAuth,
  ctx: CommandAuthenticatedInvocationContext,
): Promise<void> {
  const secrets = await runSecretsScan(files, auth, ctx);
  const secretsFailed = secrets !== null && secrets.exitCode !== 0;
  const agentic = secretsFailed
    ? null
    : await buildSqaaJsonReport(options, ctx.connection, {
        telemetryCallerCommand: SQAA_ANALYZE_CALLER_COMMAND,
        telemetryCtx: ctx,
      });

  if (agentic) await enrichForbiddenGlobalError(agentic, ctx.connection);
  printCombinedReport(secrets?.report ?? null, agentic, ctx.console);

  if (secretsFailed) {
    process.exitCode = secrets.exitCode;
  } else if (agentic) {
    applyExitCode(
      agentic.summary.totalIssues,
      agentic.summary.totalFailures,
      agentic.globalError !== undefined,
      hasServiceFailure(agentic.files),
    );
  }
}

async function runSecretsScan(
  files: string[],
  auth: ResolvedAuth,
  ctx: CommandAuthenticatedInvocationContext,
): Promise<{ report: SecretsReport; exitCode: number } | null> {
  const binaryPath = resolveSecretsBinaryPath();
  if (binaryPath === null) return null;

  let scan: Awaited<ReturnType<typeof scanAndEmitSecrets>>;
  try {
    scan = await scanAndEmitSecrets(
      SECRETS_CALLER_COMMANDS.analyze,
      auth,
      () => runSecretsBinary(binaryPath, files, auth),
      ctx,
    );
  } catch (scanError) {
    const message = scanError instanceof Error ? scanError.message : String(scanError);
    return {
      report: secretsReport([], undefined, message),
      exitCode: SECRETS_SCAN_FAILURE_EXIT_CODE,
    };
  }
  const { result } = scan;
  const exitCode = result.exitCode ?? SECRETS_SCAN_FAILURE_EXIT_CODE;
  const { issues, errors } = parseSecretsJson(result.stdout);
  // Exit 0 (clean) and EXIT_CODE_SECRETS_FOUND (secrets found) are both expected outcomes. Any
  // other exit code is a crash — parseSecretsJson returns [] there, so surface an explicit error
  // to distinguish a crash from a genuine "no findings" result.
  let error: string | undefined;
  if (result.exitCode === null) {
    error = `secrets binary was terminated by signal ${result.signal ?? 'unknown'}`;
  } else if (exitCode !== 0 && exitCode !== EXIT_CODE_SECRETS_FOUND) {
    error = `secrets binary exited with unexpected code ${String(exitCode)}`;
  }

  return { report: secretsReport(issues, errors, error), exitCode };
}
