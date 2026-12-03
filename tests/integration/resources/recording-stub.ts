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

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

import type { RecordingStubConfig } from '../harness/recording-stub.ts';

const config = JSON.parse(
  readFileSync(`${process.execPath}.stub.json`, 'utf-8'),
) as RecordingStubConfig;
const args = process.argv.slice(2);
const env = config.captureEnv?.length
  ? Object.fromEntries(config.captureEnv.map((key) => [key, process.env[key]]))
  : undefined;
const invocationIndex =
  config.sequence && existsSync(config.invocationsFile)
    ? readFileSync(config.invocationsFile, 'utf-8').trim().split('\n').filter(Boolean).length
    : 0;
appendFileSync(config.invocationsFile, JSON.stringify({ argv: args, env }) + '\n');

if (config.delegate) {
  const result = spawnSync(config.delegate, args, { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

const response =
  config.sequence?.[invocationIndex] ?? config.responses?.[args[0] ?? ''] ?? config.fallback ?? {};
if (response.delayMs) await Bun.sleep(response.delayMs);
if (response.stdout) process.stdout.write(response.stdout);
if (response.stderr) process.stderr.write(response.stderr);
process.exit(response.exitCode ?? 0);
