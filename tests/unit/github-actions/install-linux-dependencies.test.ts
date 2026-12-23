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

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'bun:test';
import { load } from 'js-yaml';

const repositoryRoot = resolve(import.meta.dir, '../../..');
const actionPath = '.github/actions/run-integration-and-e2e/action.yml';
const update = 'update -o APT::Update::Error-Mode=any';
const install = 'install -y libsecret-1-0 gnome-keyring dbus-x11 unzip';
const aptFailureStatus = 100;
const suiteFailureStatus = 7;

// BASH_ENV replaces privileged commands in both the action shell and its helper.
const mocks = String.raw`
sudo() {
  if [ "$1" != apt-get ]; then
    echo "Unexpected privileged command" >&2
    return 1
  fi
  "$@"
}
apt-get() {
  local operation="$1" count=0
  printf '%s\n' "$*" >> "$APT_FIXTURE/commands"
  if [ -f "$APT_FIXTURE/$operation-count" ]; then
    read -r count < "$APT_FIXTURE/$operation-count"
  fi
  count=$((count + 1))
  echo "$count" > "$APT_FIXTURE/$operation-count"
  if [ "$operation" = "$FAIL_OPERATION" ] &&
    { [ "$FAIL_COUNT" = always ] || [ "$count" -le "$FAIL_COUNT" ]; }; then
    echo "E: Hash Sum mismatch ($operation attempt $count)" >&2
    return "$FAIL_STATUS"
  fi
}
sleep() {
  printf 'sleep %s\n' "$*" >> "$APT_FIXTURE/commands"
}
run_test_suite() {
  echo suite >> "$APT_FIXTURE/commands"
  return "$SUITE_STATUS"
}
`;

type Action = {
  runs: { steps: Array<{ name?: string; if?: string; run?: string }> };
};

describe.skipIf(process.platform !== 'linux')('Linux CI dependency setup', () => {
  const fixtures: string[] = [];

  afterEach(() => {
    for (const fixture of fixtures.splice(0)) {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  function runSetup({
    operation = '',
    failures = '0',
    failureStatus = aptFailureStatus,
    suiteStatus = 0,
  } = {}) {
    const fixture = mkdtempSync(join(tmpdir(), 'linux-apt-retry-'));
    fixtures.push(fixture);
    const bashEnv = join(fixture, 'mocks.sh');
    writeFileSync(bashEnv, mocks);
    writeFileSync(join(fixture, 'commands'), '');
    const action = load(readFileSync(join(repositoryRoot, actionPath), 'utf8')) as Action;
    const step = action.runs.steps.find((entry) =>
      entry.name?.startsWith('Install keychain and archive dependencies'),
    );
    expect(step?.if).toBe("${{ inputs.os == 'linux' }}");
    expect(step?.run).toBe(
      'bash .github/actions/run-integration-and-e2e/install-linux-dependencies.sh',
    );
    const result = Bun.spawnSync(
      ['bash', '-e', '-o', 'pipefail', '-c', `${step!.run}\nrun_test_suite`],
      {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          BASH_ENV: bashEnv,
          APT_FIXTURE: fixture,
          FAIL_OPERATION: operation,
          FAIL_COUNT: failures,
          FAIL_STATUS: String(failureStatus),
          SUITE_STATUS: String(suiteStatus),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    return {
      status: result.exitCode,
      output: result.stdout.toString() + result.stderr.toString(),
      commands: readFileSync(join(fixture, 'commands'), 'utf8').trim().split('\n'),
    };
  }

  it('installs once without a delay and runs the test suite once', () => {
    const result = runSetup();
    expect(result.status).toBe(0);
    expect(result.commands).toEqual([update, install, 'suite']);
  });

  it.each(['update', 'install'])('recovers from a transient %s failure', (operation) => {
    const result = runSetup({ operation, failures: '1' });
    expect(result.status).toBe(0);
    expect(result.commands).toEqual([
      update,
      ...(operation === 'install' ? [install] : []),
      'sleep 10',
      update,
      install,
      'suite',
    ]);
    expect(result.output).toContain(`E: Hash Sum mismatch (${operation} attempt 1)`);
    expect(result.output).toContain('attempt 2/3');
  });

  it('can recover on the final attempt', () => {
    const result = runSetup({ operation: 'update', failures: '2' });
    expect(result.status).toBe(0);
    expect(result.commands).toEqual([
      update,
      'sleep 10',
      update,
      'sleep 10',
      update,
      install,
      'suite',
    ]);
  });

  it.each(['update', 'install'])('stops after three persistent %s failures', (operation) => {
    const result = runSetup({ operation, failures: 'always' });
    const attempt = operation === 'install' ? [update, install] : [update];
    expect(result.status).toBe(aptFailureStatus);
    expect(result.commands).toEqual([...attempt, 'sleep 10', ...attempt, 'sleep 10', ...attempt]);
    expect(result.output).toContain(`E: Hash Sum mismatch (${operation} attempt 3)`);
    expect(result.output).toContain('failed after 3 attempts (exit 100)');
  });

  it('preserves the final package command exit status', () => {
    const failureStatus = 42;
    const result = runSetup({ operation: 'install', failures: 'always', failureStatus });
    expect(result.status).toBe(failureStatus);
    expect(result.output).toContain('failed after 3 attempts (exit 42)');
    expect(result.commands).not.toContain('suite');
  });

  it('does not retry a failed test suite', () => {
    const result = runSetup({ suiteStatus: suiteFailureStatus });
    expect(result.status).toBe(suiteFailureStatus);
    expect(result.commands).toEqual([update, install, 'suite']);
  });
});
