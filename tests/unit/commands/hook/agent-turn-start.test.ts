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

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { getStopAgentAdapter } from '@/commands/hook/agent-stop/index.ts';
import { agentTurnStart } from '@/commands/hook/agent-turn-start.ts';
import * as stdin from '@/commands/hook/stdin.ts';
import * as git from '@/core/host/git/exec.ts';
import * as baseline from '@/core/vortex/deep-analysis/turn-baseline.ts';

const SHA = 'a'.repeat(40);

describe('turn-start baseline capability', () => {
  let read: ReturnType<typeof spyOn<typeof stdin, 'readStdinJson'>>;
  let runGit: ReturnType<typeof spyOn<typeof git, 'tryRunGit'>>;
  let open: ReturnType<typeof spyOn<typeof baseline, 'openTurnBaseline'>>;
  const adapter = getStopAgentAdapter('codex')!;
  const originalCapability = adapter.recordsTurnBaselines;

  beforeEach(() => {
    read = spyOn(stdin, 'readStdinJson').mockResolvedValue({ session_id: 'session', cwd: '/repo' });
    runGit = spyOn(git, 'tryRunGit').mockResolvedValue(SHA);
    open = spyOn(baseline, 'openTurnBaseline').mockImplementation(() => undefined);
  });
  afterEach(() => {
    adapter.recordsTurnBaselines = originalCapability;
    read.mockRestore();
    runGit.mockRestore();
    open.mockRestore();
  });

  it('does not read stdin without the capability', async () => {
    expect(await agentTurnStart('codex')).toEqual({ agentSessionId: null });
    expect(read).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
  it('records a baseline for any adapter that declares the capability', async () => {
    adapter.recordsTurnBaselines = true;
    expect(await agentTurnStart('codex')).toEqual({ agentSessionId: 'session' });
    expect(open).toHaveBeenCalledWith({ agent: 'codex', session_id: 'session' }, SHA);
  });
});
