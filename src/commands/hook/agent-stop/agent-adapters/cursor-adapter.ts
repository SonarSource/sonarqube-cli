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

import { absoluteCursorPath } from '../../cursor-ignore.ts';
import type { StopAgentAdapter } from '../types.ts';

interface CursorStopPayload {
  conversation_id: string;
  generation_id?: unknown;
  workspace_roots?: unknown;
  status?: 'completed' | 'aborted' | 'error';
}

export const cursorAdapter: StopAgentAdapter = {
  parse: (payload) => {
    const p = payload as CursorStopPayload;
    const generationId =
      typeof p.generation_id === 'string' && p.generation_id.trim() ? p.generation_id : undefined;
    const workspaceRoots = Array.isArray(p.workspace_roots)
      ? p.workspace_roots
          .map((root) => absoluteCursorPath(root))
          .filter((path) => path !== undefined)
      : [];
    return {
      sessionId: p.conversation_id,
      cwd: undefined,
      editedTurn: { generationId, workspaceRoots },
      skipAnalysisReason: p.status !== 'completed' ? `agent status is ${p.status}` : undefined,
    };
  },
  emit: ({ findings }) => ({ followup_message: findings }),
};
