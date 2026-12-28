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

import logger from '@/core/observability/logger.ts';
import { recordTurnEdit } from '@/core/vortex/deep-analysis/turn-edits.ts';

import { absoluteCursorPath } from './cursor-ignore.ts';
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
    if (typeof conversation_id === 'string' && conversation_id.trim())
      agentSessionId = conversation_id;
    const path = absoluteCursorPath(file_path);
    if (agentSessionId && typeof generation_id === 'string' && generation_id.trim() && path) {
      recordTurnEdit({ agent: 'cursor', session_id: agentSessionId }, generation_id, path);
    }
  } catch (error) {
    logger.debug('Grok Build file edit was not recorded', error);
  }
  return { agentSessionId };
}
