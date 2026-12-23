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

import { randomUUID } from 'node:crypto';

import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import {
  type CommandInvocationContext,
  TelemetryFact,
} from '@/core/commands/invocation-context.ts';
import { buildStatsFromTelemetry, upsertRuleMessages } from '@/core/stats/facts.ts';

import { type AnalysisCompletedPayload, CLI_ANALYSIS_COMPLETED } from './analysis-completed.ts';
import type { RunTally } from './sqaa-analysis.ts';
import type { SqaaIssue } from './sqaa-wire-types.ts';

export const SQAA_ANALYZE_CALLER_COMMAND = 'analyze';

export const SQAA_ANALYZE_AGENTIC_CALLER_COMMAND = 'analyze agentic';

export const SQAA_VERIFY_CALLER_COMMAND = 'verify';

export const SQAA_CLAUDE_POST_TOOL_USE_CALLER_COMMAND = 'claude-post-tool-use';

export const SQAA_CODEX_POST_TOOL_USE_CALLER_COMMAND = 'codex-post-tool-use';

export const SQAA_OPENCODE_POST_TOOL_USE_CALLER_COMMAND = 'opencode-post-tool-use';

export const SQAA_DEVIN_POST_TOOL_USE_CALLER_COMMAND = 'devin-post-tool-use';
export const SQAA_PI_POST_TOOL_USE_CALLER_COMMAND = 'pi-post-tool-use';

export const SQAA_AGENT_STOP_CALLER_COMMAND = 'agent-stop';

export type SqaaTelemetryCallerCommand =
  | typeof SQAA_AGENT_STOP_CALLER_COMMAND
  | typeof SQAA_ANALYZE_CALLER_COMMAND
  | typeof SQAA_ANALYZE_AGENTIC_CALLER_COMMAND
  | typeof SQAA_VERIFY_CALLER_COMMAND
  | typeof SQAA_CLAUDE_POST_TOOL_USE_CALLER_COMMAND
  | typeof SQAA_CODEX_POST_TOOL_USE_CALLER_COMMAND
  | typeof SQAA_OPENCODE_POST_TOOL_USE_CALLER_COMMAND
  | typeof SQAA_DEVIN_POST_TOOL_USE_CALLER_COMMAND
  | typeof SQAA_PI_POST_TOOL_USE_CALLER_COMMAND;

/**
 * PostToolUse SQAA hooks are non-blocking (process always exits 0). Telemetry should
 * record that real exit, not the would-be CLI exit. Use findings_count, errors_count,
 * and failures_count for analysis outcomes.
 */
export const SQAA_HOOK_TELEMETRY_EXIT_CODE = 0;

export interface SqaaRuleCountsDetails {
  rule_keys: string[];
  counts_by_rule: Record<string, number>;
}

export function collectRuleCounts(
  issues: ReadonlyArray<Pick<SqaaIssue, 'rule'>>,
): SqaaRuleCountsDetails {
  const countsByRule: Record<string, number> = {};
  for (const issue of issues) {
    countsByRule[issue.rule] = (countsByRule[issue.rule] ?? 0) + 1;
  }
  return {
    rule_keys: Object.keys(countsByRule).sort((a, b) => a.localeCompare(b)),
    counts_by_rule: countsByRule,
  };
}

function collectIssuesFromTally(tally: RunTally): SqaaIssue[] {
  const issues: SqaaIssue[] = [];
  for (const result of tally.allResults) {
    if ('failure' in result) continue;
    issues.push(...result.issues);
  }
  return issues;
}

function countErrorsByCode(tally: RunTally): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const result of tally.allResults) {
    if ('failure' in result) continue;
    for (const { code } of result.errors ?? []) {
      counts[code] = (counts[code] ?? 0) + 1;
    }
  }
  return counts;
}

function collectRuleMessages(
  issues: ReadonlyArray<Pick<SqaaIssue, 'rule' | 'message'>>,
): Record<string, string> {
  const messages: Record<string, string> = {};
  for (const issue of issues) {
    messages[issue.rule] = issue.message;
  }
  return messages;
}

/**
 * Record a CliAnalysisCompleted fact for one SQAA run.
 *
 * Pass `exitCode` from the command handler. Omit or pass `null` when the invocation has no exit.
 * PostToolUse hooks pass {@link SQAA_HOOK_TELEMETRY_EXIT_CODE} (always 0).
 */
export function recordSqaaAnalysisTelemetry(
  ctx: CommandInvocationContext,
  auth: ResolvedAuth,
  callerCommand: SqaaTelemetryCallerCommand,
  tally: RunTally,
  durationMs: number,
  exitCode?: number | null,
): void {
  const analysisId = randomUUID();
  const findingsCount = tally.totalIssues;
  const issues = findingsCount > 0 ? collectIssuesFromTally(tally) : [];
  const ruleCounts = issues.length > 0 ? collectRuleCounts(issues) : undefined;
  const countsByErrorCode = countErrorsByCode(tally);
  const errorCounts =
    Object.keys(countsByErrorCode).length > 0
      ? { counts_by_error_code: countsByErrorCode }
      : undefined;
  const details =
    ruleCounts || errorCounts ? JSON.stringify({ ...ruleCounts, ...errorCounts }) : '';

  const fact = new TelemetryFact(
    CLI_ANALYSIS_COMPLETED,
    {
      caller_command: callerCommand,
      analyzer: 'sqaa',
      analysis_id: analysisId,
      findings_count: findingsCount,
      exit_code: exitCode ?? null,
      errors_count: tally.totalErrors,
      failures_count: tally.totalFailures,
      scan_duration_ms: durationMs,
      details,
    } satisfies AnalysisCompletedPayload,
    { auth },
  );
  ctx.recordTelemetry(fact);

  ctx.recordStats(() => {
    if (issues.length > 0) {
      upsertRuleMessages(collectRuleMessages(issues));
    }
    return buildStatsFromTelemetry(fact, {
      findingsCount,
      ruleCounts: ruleCounts?.counts_by_rule,
    });
  });
}
