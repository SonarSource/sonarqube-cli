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

import { absoluteCursorPath, cursorTurnId } from '../../cursor-payload.ts';
import type { StopAgentAdapter } from '../types.ts';

interface CursorStopPayload {
  conversation_id?: unknown;
  generation_id?: unknown;
  workspace_roots?: unknown;
  status?: 'completed' | 'aborted' | 'error';
}

export const cursorAdapter: StopAgentAdapter = {
  parse: (payload) => {
    const p = payload as CursorStopPayload;
    const workspaceRoots = Array.isArray(p.workspace_roots)
      ? p.workspace_roots
          .map((root) => absoluteCursorPath(root))
          .filter((path) => path !== undefined)
      : [];
    return {
      sessionId: cursorTurnId(p.conversation_id) ?? '',
      generationId: cursorTurnId(p.generation_id),
      workspaceRoots,
      skipAnalysisReason: p.status === 'completed' ? undefined : 'turn did not complete',
    };
  },
  emit: ({ findings }) => ({ followup_message: findings }),
};
