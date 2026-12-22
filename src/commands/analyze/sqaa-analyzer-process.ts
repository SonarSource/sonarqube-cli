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

// The Vortex analysis commands the CAG binary hosts: `a3s analyze`, and the session snapshot its diffs compare against.

import {
  type CagSubprocessResult,
  runCagSubprocess,
} from '@/commands/integrate/_common/context-augmentation.ts';
import {
  buildContextAugmentationEnv,
  type ContextAugmentationEnvContext,
} from '@/core/host/context-augmentation-env.ts';

// The project's daemon may have to start first (up to 120 s). One run can then send several batches, each up to 4 attempts x 60 s plus retry backoff, so DEEP needs minutes.
const ANALYZE_TIMEOUT_MS = 600_000;

export interface RunSqaaAnalyzeParams {
  binaryPath: string;
  /** The `a3s analyze` request document, written to the process's stdin. */
  request: string;
  context: ContextAugmentationEnvContext & { workspaceDir: string };
}

/** Runs `a3s analyze`, which answers the request on stdin with one response document on stdout. */
export async function runSqaaAnalyze(p: RunSqaaAnalyzeParams): Promise<CagSubprocessResult> {
  return runCagSubprocess(p.binaryPath, ['a3s', 'analyze'], {
    projectRoot: p.context.workspaceDir,
    env: await buildContextAugmentationEnv(p.context),
    stdinData: p.request,
    timeoutMs: ANALYZE_TIMEOUT_MS,
  });
}

// The command starts the project's daemon when needed (up to 120 s), then returns once the daemon has started the job.
const SESSION_SNAPSHOT_TIMEOUT_MS = 130_000;

export interface StartSqaaSessionSnapshotParams {
  sessionId: string;
  root: string;
  startedAtMs: number;
  /** The project whose daemon records the snapshot: the same one the session-start context and the analyses use. */
  context: ContextAugmentationEnvContext & { workspaceDir: string };
}

/** Has the project's daemon snapshot `root` as the baseline of the agent session's changed lines. */
export async function startSqaaSessionSnapshot(
  binaryPath: string,
  p: StartSqaaSessionSnapshotParams,
): Promise<CagSubprocessResult> {
  return runCagSubprocess(
    binaryPath,
    [
      'a3s',
      'session',
      'snapshot',
      '--session-id',
      p.sessionId,
      '--root',
      p.root,
      '--started-at-ms',
      String(p.startedAtMs),
    ],
    {
      projectRoot: p.context.workspaceDir,
      env: await buildContextAugmentationEnv(p.context),
      timeoutMs: SESSION_SNAPSHOT_TIMEOUT_MS,
    },
  );
}
