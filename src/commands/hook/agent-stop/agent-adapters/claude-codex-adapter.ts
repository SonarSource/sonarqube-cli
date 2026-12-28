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

import type { StopAgentAdapter } from '../types.ts';

interface ClaudeCodexStopPayload {
  session_id: string;
  cwd: string;
}

export const claudeCodexAdapter: StopAgentAdapter = {
  parse: (payload) => {
    const p = payload as ClaudeCodexStopPayload;
    return { mode: 'change-set', sessionId: p.session_id, cwd: p.cwd };
  },
  emit: ({ findings }) => ({ decision: 'block', reason: findings }),
};

export const claudeAdapter: StopAgentAdapter = {
  ...claudeCodexAdapter,
  supportsSystemMessage: true,
  recordsTurnBaselines: true,
  emit: (output) => ({
    ...(output.findings ? { decision: 'block', reason: output.findings } : {}),
    ...(output.systemMessage ? { systemMessage: output.systemMessage } : {}),
  }),
};
