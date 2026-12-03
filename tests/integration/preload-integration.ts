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
// Windows the first cold launch is scanned by Defender and can take ~8s, and
// under `--parallel` several spawns contend at once. Bun's default 5000ms
// per-test timeout sits below that, so slow-but-correct spawns fail randomly.
//
// Align the per-test ceiling with the harness's own per-spawn guard, which
// already kills and reports a genuinely hung CLI at this limit
// (see interactive-session.ts). Fast tests still return immediately — this only
// raises the ceiling for failures, so green runs are unaffected. Individual
// tests may still tighten or loosen their own budget via setDefaultTimeout().

import { setDefaultTimeout } from 'bun:test';

import { DEFAULT_CLI_TIMEOUT_MS } from './harness/cli-runner';

setDefaultTimeout(DEFAULT_CLI_TIMEOUT_MS);
