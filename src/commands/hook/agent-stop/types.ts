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

import type { SqaaJsonReport } from '@/commands/analyze/sqaa-display.ts';
import type { SqaaPath } from '@/commands/analyze/sqaa-paths.ts';
import type { AnalyzeSqaaOptions } from '@/commands/analyze/sqaa-types.ts';
import type { SonarConnection } from '@/core/server/connection.ts';
import type { TurnEditSnapshot } from '@/core/vortex/deep-analysis/turn-edits.ts';

export type StopAgent = 'claude' | 'codex' | 'copilot' | 'cursor' | 'devin' | 'opencode' | 'pi';

export interface ChangeSetInput {
  mode: 'change-set';
  sessionId: string;
  cwd: string | undefined;
  skipAnalysisReason?: string;
}

export interface EditedTurnInput {
  mode: 'edited-turn';
  sessionId: string;
  generationId: string | undefined;
  workspaceRoots: string[];
  skipAnalysisReason?: string;
}

export type StopInput = ChangeSetInput | EditedTurnInput;

export interface StopTarget {
  options: AnalyzeSqaaOptions;
  formatReport: (report: SqaaJsonReport) => string | null;
  validateFiles?: (files?: readonly SqaaPath[]) => Promise<boolean>;
}

export interface StopTurnPlan {
  connection: SonarConnection;
  targets: StopTarget[];
  fingerprint: string;
  turn?: TurnEditSnapshot;
  refresh: () => Promise<string>;
  findingsHeader: string;
  staleReason: string;
  supportsSystemMessage?: boolean;
  notice?: string;
}

export interface StopOutput {
  findings: string;
  systemMessage?: string;
}

export interface StopAgentAdapter {
  supportsSystemMessage?: boolean;
  recordsTurnBaselines?: boolean;
  parse: (payload: unknown) => StopInput;
  emit: (output: StopOutput) => unknown;
}
