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

// Shared guard for hook handlers — resolves auth and binary path, throwing
// MissingDependenciesError if either is unavailable so handlers fail loudly.

import { createHash } from 'node:crypto';

import { scanAndEmitSecrets } from '@/commands/analyze/secrets-analysis-telemetry.ts';
import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import type { SecretsCallerCommand } from '@/core/config-constants.ts';
import { CliErrorBase } from '@/core/errors.ts';
import { resolveSecretsBinaryPath } from '@/core/host/install/secrets.ts';
import { AUTH_LOGIN_HINT } from '@/core/ui/components/agent-prompt-hint.ts';
import type { Console } from '@/core/ui/console.ts';

import {
  runSecretsBinary,
  runSecretsBinaryOnText,
  type SecretsJsonIssue,
} from '../analyze/secrets.ts';

export interface HookDependencies {
  auth: ResolvedAuth;
  binaryPath: string;
}

export const SECRETS_INACTIVE_UNAUTHENTICATED = `SonarQube secret scanning is inactive: not authenticated. ${AUTH_LOGIN_HINT}`;
export const SECRETS_INACTIVE_BINARY_MISSING =
  "SonarQube secret scanning is inactive: analyzer not installed. Re-run 'sonar integrate'.";
export const HOOK_INACTIVE_UNAUTHENTICATED = `SonarQube code scanning is inactive: not authenticated. ${AUTH_LOGIN_HINT}`;

export class MissingDependenciesError extends CliErrorBase {
  constructor(message: string) {
    super(message);
    this.name = 'MissingDependenciesError';
  }
}

export function handleScanError(
  context: 'Commit' | 'Push',
  err: Error,
  auth: ResolvedAuth,
  console: Console,
): void {
  if (auth.comesFromEnv()) {
    throw new CommandFailedError('Secrets scan failed.', {
      remediationHint:
        "Run 'sonar integrate' again or run 'sonar analyze secrets -- <files>' manually to debug the analyzer.",
    });
  }
  console.warn(
    `Secrets scan failed. ${context} is not blocked, but secrets were not checked. Reason: ${err.message}`,
  );
}

export async function resolveAuthAndSecrets(
  ctx: CommandInvocationContext,
): Promise<HookDependencies> {
  const auth = await ctx.resolveAuthOrNull();
  if (!auth) {
    throw new MissingDependenciesError(SECRETS_INACTIVE_UNAUTHENTICATED);
  }

  const binaryPath = resolveSecretsBinaryPath();
  if (!binaryPath) throw new MissingDependenciesError(SECRETS_INACTIVE_BINARY_MISSING);

  return { auth, binaryPath };
}

export async function runAndEmitFileSecretsScan(
  callerCommand: SecretsCallerCommand,
  deps: HookDependencies,
  filePath: string,
  ctx: CommandInvocationContext,
): Promise<number> {
  const { result } = await scanAndEmitSecrets(
    callerCommand,
    deps.auth,
    () => runSecretsBinary(deps.binaryPath, [filePath], deps.auth),
    ctx,
  );
  return result.exitCode ?? 1;
}

export async function runAndEmitTextSecretsScan(
  callerCommand: SecretsCallerCommand,
  deps: HookDependencies,
  text: string,
  ctx: CommandInvocationContext,
): Promise<number> {
  const { exitCode } = await runAndEmitTextSecretsScanWithIssues(callerCommand, deps, text, ctx);
  return exitCode;
}

/**
 * Same scan as {@link runAndEmitTextSecretsScan}, but also returns the parsed issues (location +
 * masked replacement per finding) instead of discarding them — needed by callers that redact the
 * text in place rather than only deciding whether to block (e.g. OpenCode's `prompt` hook).
 */
export async function runAndEmitTextSecretsScanWithIssues(
  callerCommand: SecretsCallerCommand,
  deps: HookDependencies,
  text: string,
  ctx: CommandInvocationContext,
): Promise<{ exitCode: number; issues: SecretsJsonIssue[] }> {
  // Hash, not the raw text, so prompt content never lands in the ledger.
  const source = createHash('sha256').update(text).digest('hex');
  const { result, parsed } = await scanAndEmitSecrets(
    callerCommand,
    deps.auth,
    () => runSecretsBinaryOnText(deps.binaryPath, text, deps.auth),
    ctx,
    source,
  );
  return { exitCode: result.exitCode ?? 1, issues: parsed.issues };
}
