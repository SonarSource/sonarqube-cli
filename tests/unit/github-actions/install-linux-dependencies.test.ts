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

import { describe, expect, it } from 'bun:test';

const script = '.github/actions/run-integration-and-e2e/install-linux-dependencies.sh';
const update = 'apt-get update';
const install = 'apt-get install -y libsecret-1-0 gnome-keyring dbus-x11 unzip';

function run(...statuses: number[]) {
  const shell = `
    PATH=''
    statuses=("$@")
    index=0
    sudo() { echo "$*"; return "\${statuses[index++]:-0}"; }
    sleep() { echo "sleep $1"; }
    source "$0"
  `;
  const result = Bun.spawnSync(['bash', '-c', shell, script, ...statuses.map(String)], {
    cwd: import.meta.dir + '/../../..',
    timeout: 2000,
  });
  return {
    code: result.exitCode,
    calls: result.stdout
      .toString()
      .split('\n')
      .filter((line) => /^(apt-get|sleep) /.test(line)),
  };
}

describe.skipIf(process.platform === 'win32')('Linux CI dependency setup', () => {
  it('installs immediately on success', () => {
    expect(run()).toEqual({ code: 0, calls: [update, install] });
  });

  it('retries a failed update before installing', () => {
    expect(run(100)).toEqual({ code: 0, calls: [update, 'sleep 10', update, install] });
  });

  it('stops after three failed installs and preserves the last exit code', () => {
    expect(run(0, 100, 0, 100, 0, 42)).toEqual({
      code: 42,
      calls: [update, install, 'sleep 10', update, install, 'sleep 10', update, install],
    });
  });
});
