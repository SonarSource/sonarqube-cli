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

// Test fixture compiled to a real executable via `bun build --compile` so
// Windows can spawn it as a PE binary. The text scripts we used to write at
// test time fail synchronously on Windows because the file is named `.exe`
// but contains shell/CMD source.
//
// Parameterized by env vars set per-test via the harness:
//   CAG_STUB_SENTINEL     — path to append one JSON line per non-version call
//   CAG_STUB_INIT_EXIT    — exit code returned for `tool …` subcommands (default 0).
//                           Name kept for backwards compatibility with harness builder
//                           callers; covers `tool integrate` and the legacy `init`
//                           subcommand alike.
//   CAG_STUB_PRINT_SKILL_EXIT — exit code returned for `tool print-skill` (default 0); a non-zero code also writes a line to stderr
//   CAG_STUB_PRINT_SKILL_EMPTY — when "1", `tool print-skill` exits 0 with empty stdout
//   CAG_STUB_SESSION_CONTEXT_EXIT — exit code returned for `tool print-session-start-context` (default 0)
//   CAG_STUB_SESSION_CONTEXT_STDOUT — a line emitted to stdout by `tool print-session-start-context`
//   CAG_STUB_STOP_ALL_EXIT — exit code returned for `tool stop --all` (default 0)
//   CAG_STUB_STDOUT_LINE  — a line emitted to stdout on non-`print-session-start-context` and non-`print-skill` calls
//   CAG_STUB_STDERR_LINE  — a line emitted to stderr on non-`print-session-start-context` and non-`print-skill` calls
//   CAG_STUB_ANALYZE_STDOUT — the document `a3s analyze` writes to stdout (default: none)
//   CAG_STUB_SNAPSHOT_DELAY_MS — how long `a3s session snapshot` runs before it is recorded (default 0)
//   CAG_STUB_ANALYZE_EXIT — exit code returned for `a3s analyze` (default 0)
//
// `a3s analyze` reads its request from stdin; the invocation log records it as `stdin`.

import { appendFileSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);

if (args[0] === '--version') {
  // verifyInstallation() requires a zero exit code.
  console.log('sonar-context-augmentation 0.0.0-test');
  process.exit(0);
}

// Other subcommands inherit the CLI's stdin, so only `a3s analyze` may read it without blocking.
const isAnalyze = args[0] === 'a3s' && args[1] === 'analyze';
const stdin = isAnalyze ? readFileSync(0, 'utf-8') : undefined;

const snapshotDelayMs = Number(process.env.CAG_STUB_SNAPSHOT_DELAY_MS ?? '0');
if (args[0] === 'a3s' && args[1] === 'session' && snapshotDelayMs > 0) {
  await Bun.sleep(snapshotDelayMs);
}

const sentinel = process.env.CAG_STUB_SENTINEL;
if (sentinel) {
  const contextEnv: Record<string, string> = {};
  copyEnvValue(contextEnv, 'SONAR_CONTEXT_ORGANIZATION');
  copyEnvValue(contextEnv, 'SONAR_CONTEXT_ORGANIZATION_ID');
  copyEnvValue(contextEnv, 'SONAR_CONTEXT_PROJECT');
  copyEnvValue(contextEnv, 'SONAR_CONTEXT_TOKEN');
  copyEnvValue(contextEnv, 'SONAR_CONTEXT_URL');
  copyEnvValue(contextEnv, 'SONAR_CONTEXT_INVOCATION_ID');
  copyEnvValue(contextEnv, 'SONAR_CONTEXT_WORKSPACE_ROOT');

  const entry = JSON.stringify({
    argv: args,
    env: contextEnv,
    ...(stdin === undefined ? {} : { stdin }),
  });
  appendFileSync(sentinel, entry + '\n');
}

const RADIX = 10;
if (isAnalyze) {
  const document = process.env.CAG_STUB_ANALYZE_STDOUT;
  if (document) process.stdout.write(document + '\n');
  process.exit(Number.parseInt(process.env.CAG_STUB_ANALYZE_EXIT ?? '0', RADIX));
}

if (args[0] === 'tool' && args[1] === 'print-session-start-context') {
  const contextLine = process.env.CAG_STUB_SESSION_CONTEXT_STDOUT;
  if (contextLine) process.stdout.write(contextLine + '\n');
  process.exit(Number.parseInt(process.env.CAG_STUB_SESSION_CONTEXT_EXIT ?? '0', RADIX));
}

if (args[0] === 'tool' && args[1] === 'print-skill') {
  const exitCode = Number.parseInt(process.env.CAG_STUB_PRINT_SKILL_EXIT ?? '0', RADIX);
  if (exitCode === 0 && process.env.CAG_STUB_PRINT_SKILL_EMPTY !== '1') {
    const scaEnabledArg = args.find((arg) => arg.startsWith('--sca-enabled='));
    process.stdout.write(`# Generated CAG skill\n${scaEnabledArg ?? '--sca-enabled=false'}\n`);
  }
  if (exitCode !== 0) process.stderr.write('stub print-skill failure\n');
  process.exit(exitCode);
}

const stdoutLine = process.env.CAG_STUB_STDOUT_LINE;
const stderrLine = process.env.CAG_STUB_STDERR_LINE;
if (stdoutLine) process.stdout.write(stdoutLine + '\n');
if (stderrLine) process.stderr.write(stderrLine + '\n');

if (args[0] === 'tool' && args[1] === 'stop' && args[2] === '--all') {
  process.exit(Number.parseInt(process.env.CAG_STUB_STOP_ALL_EXIT ?? '0', RADIX));
}
if (args[0] === 'tool' || args[0] === 'init') {
  process.exit(Number.parseInt(process.env.CAG_STUB_INIT_EXIT ?? '0', RADIX));
}
process.exit(0);

function copyEnvValue(target: Record<string, string>, key: string): void {
  const value = process.env[key];
  if (value !== undefined) {
    target[key] = value;
  }
}
