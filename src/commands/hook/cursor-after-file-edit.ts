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

import { canonicalRegularFile } from '@/core/io/fs-utils.ts';
import logger from '@/core/observability/logger.ts';
import { recordTurnEdit } from '@/core/vortex/deep-analysis/turn-edits.ts';

import { absoluteCursorPath, cursorTurnId } from './cursor-payload.ts';
import type { HookCommandResult } from './hook-command-result.ts';
import { readStdinJson } from './stdin.ts';

export async function cursorAfterFileEdit(): Promise<HookCommandResult> {
  let agentSessionId: string | null = null;
  try {
    const { conversation_id, generation_id, file_path } = await readStdinJson<{
      conversation_id?: unknown;
      generation_id?: unknown;
      file_path?: unknown;
    }>();
    agentSessionId = cursorTurnId(conversation_id) ?? null;
    const generationId = cursorTurnId(generation_id);
    const path = absoluteCursorPath(file_path);
    const file = path && canonicalRegularFile(path);
    if (agentSessionId && generationId && file) {
      recordTurnEdit({ agent: 'cursor', session_id: agentSessionId }, generationId, file);
    }
  } catch {
    logger.debug('Grok Build file edit was not recorded');
  }
  return { agentSessionId };
}
