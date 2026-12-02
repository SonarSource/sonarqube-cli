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
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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

if (config.agent) {
  const marker = join(
    process.env.HOME ?? process.env.USERPROFILE ?? '.',
    `.fake-agent-plugin-${config.agent}`,
  );
  // Agents that install the CLI's pinned bundle start with a marketplace copy, which the CLI leaves
  // alone, so specs unrelated to plugins do not depend on a pinned bundle.
  const startsInstalled =
    ['claude', 'codex', 'copilot'].includes(config.agent) && !existsSync(`${marker}-missing`);
  const installed = startsInstalled || existsSync(marker);
  if (config.agent === 'opencode' && args[0] === '--version') process.exit(1);
  if (config.agent === 'codex' && args.join(' ') === 'plugin marketplace list --json') {
    process.stdout.write('{"marketplaces":[]}');
  } else if (args.includes('list')) {
    const output: Record<string, [string, string]> = {
      claude: ['[]', '[{"id":"sonarqube@claude-plugins-official","scope":"user"}]'],
      codex: ['{"installed":[]}', '{"installed":[{"pluginId":"sonarqube@sonar"}]}'],
      copilot: [
        '[]',
        '[{"name":"sonarqube","marketplace":"awesome-copilot","source":"installed"}]',
      ],
      agy: ['[]', '[{"name":"sonarqube"}]'],
      devin: ['No plugins installed.', 'Installed plugins\n\n  • sonarqube v2.7.0'],
      pi: [
        'No packages installed.',
        'User packages:\n  git:github.com/SonarSource/sonarqube-agent-plugins',
      ],
      opencode: [
        'No plugins found',
        'ID  VERSION  SOURCE\nsonarqube  2.7.0  github:SonarSource/sonarqube-agent-plugins#master',
      ],
    };
    process.stdout.write(output[config.agent]?.[installed ? 1 : 0] ?? '');
  } else if (args.includes('install') || args.includes('add')) {
    writeFileSync(marker, 'installed');
  }
  process.exit(0);
}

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
