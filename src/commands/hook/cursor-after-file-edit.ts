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

import { SQLiteError } from 'bun:sqlite';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import { canonicalRegularFile } from '@/core/io/fs-utils.ts';
import logger from '@/core/observability/logger.ts';
import { reportUnexpectedError } from '@/core/observability/sentry.ts';
import { recordTurnEdit } from '@/core/vortex/deep-analysis/turn-edits.ts';

import { absoluteCursorPath, cursorTurnId } from './cursor-payload.ts';
import type { HookCommandResult } from './hook-command-result.ts';
import { readStdinJson } from './stdin.ts';

export async function cursorAfterFileEdit(): Promise<HookCommandResult> {
  const input = await readStdinJson<{
    conversation_id?: unknown;
    generation_id?: unknown;
    file_path?: unknown;
  }>().catch(() => null);
  const agentSessionId = cursorTurnId(input?.conversation_id) ?? null;
  const generationId = cursorTurnId(input?.generation_id);
  const path = absoluteCursorPath(input?.file_path);
  const file = path && canonicalRegularFile(path);
  if (!agentSessionId || !generationId || !file) return { agentSessionId };

  try {
    recordTurnEdit({ agent: 'cursor', session_id: agentSessionId }, generationId, file);
  } catch (error) {
    logger.debug('Grok Build file edit was not recorded');
    const cause = error instanceof CommandFailedError ? error.cause : error;
    const busy = cause instanceof SQLiteError && /^SQLITE_(?:BUSY|LOCKED)/.test(cause.code ?? '');
    if (cause instanceof Error && !busy) reportUnexpectedError(cause);
  }
  return { agentSessionId };
}
