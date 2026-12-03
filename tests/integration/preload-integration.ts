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

// Bun preload for the integration suite only (wired via `--preload` on the
// integration `bun test` invocations, not the global bunfig preload).
//
// Integration tests spawn the real ~117 MB compiled binary out-of-process. On
// Windows the first cold launch is scanned by Defender (~8s here, worse when
// `--parallel` fires several first-spawns at once). That cold cost otherwise
// lands inside whichever test spawns first and blows its timeout — the observed
// flakiness is a single spawn taking 8–15s, not a hang.
//
// Fix the root cause for the whole suite in one place: warm the binary once,
// here, before any timed test runs, so every test spawns an already-scanned
// image. This protects tests regardless of their individual timeout (most set
// their own explicit budget, which a raised default could not help).

import { setDefaultTimeout } from 'bun:test';

import { ISOLATED_CLI_SPAWN_ENV } from '../_common/isolated-cli-env';
import { DEFAULT_CLI_TIMEOUT_MS, getCliBinaryPath } from './harness/cli-runner';

// Margin for the minority of tests that rely on the bare default; aligns with
// the harness's own per-spawn guard (interactive-session.ts). Costs nothing on
// green runs — a passing test returns immediately. Per-test overrides still win.
setDefaultTimeout(DEFAULT_CLI_TIMEOUT_MS);

// Best-effort warm-up: never fail or hang the suite if it misbehaves. Spawn the
// same binary the harness uses until a launch returns quickly (warm) or we hit
// the attempt cap — self-tuning, so already-warm machines pay ~one cheap spawn.
try {
  const binaryPath = getCliBinaryPath();
  for (let attempt = 0; attempt < 3; attempt++) {
    const startedAt = Date.now();
    const proc = Bun.spawn([binaryPath, '--version'], {
      // Match the harness: telemetry/Sentry off, isolated config — never touch real user state.
      env: { ...process.env, ...ISOLATED_CLI_SPAWN_ENV },
      stdout: 'ignore',
      stderr: 'ignore',
    });
    const killer = setTimeout(() => proc.kill(), 20_000);
    await proc.exited;
    clearTimeout(killer);
    if (Date.now() - startedAt < 2_000) break; // binary is warm
  }
} catch {
  // Warm-up is an optimization only; fall through and let the tests run.
}
