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

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { ISOLATED_CLI_SPAWN_ENV } from '../../../_common/isolated-cli-env.ts';
import { TestHarness } from '../../harness';
import { buildHomeEnv, IS_WINDOWS, SCRIPT_EXT } from '../../harness/platform.ts';
import { installRecordingStub } from '../../harness/recording-stub.ts';

function installerCommand(installer: string, scriptPath: string): string[] {
  const script = readFileSync(join(import.meta.dir, '../../../../user-scripts', installer), 'utf8');
  if (IS_WINDOWS) {
    const main = '# --- Main ---';
    expect(script).toContain(main);
    writeFileSync(
      scriptPath,
      script.replace(
        main,
        `
function Resolve-LatestVersion { '1.0.0' }
function Get-RemoteFile($Url, $Dest) { Copy-Item -LiteralPath $env:DOWNLOAD -Destination $Dest }
function Get-RemoteFileWithAuth($Url, $Dest, $Token) { Get-RemoteFile $Url $Dest }
function Add-ToUserPath($Dir) {}
`,
      ),
    );
    return [
      'powershell.exe',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
    ];
  }

  const main = 'main "$@"';
  expect(script).toContain(main);
  writeFileSync(
    scriptPath,
    script.replace(
      main,
      `
resolve_latest_version() { echo 1.0.0; }
download_cli_artifact() { cp "$DOWNLOAD" "$4"; }
download_cli_prerelease_artifact() { cp "$DOWNLOAD" "$3"; }
main
`,
    ),
  );
  return ['/bin/bash', scriptPath];
}

for (const variant of ['install', 'install-prerelease']) {
  const installer = `${variant}${SCRIPT_EXT}`;
  describe(`${installer} post-update`, () => {
    let harness: TestHarness;

    beforeEach(async () => {
      harness = await TestHarness.create({ homeName: 'Test User' });
    });

    afterEach(async () => {
      await harness.dispose();
    });

    it.each([
      { scenario: 'fresh install', updating: false, exitCode: 0 },
      { scenario: 'upgrade', updating: true, exitCode: 0 },
      { scenario: 'failed post-update', updating: true, exitCode: 1 },
    ])(
      '$scenario',
      ({ updating, exitCode }) => {
        const home = harness.userHome;
        const dest = IS_WINDOWS
          ? home.file('AppData', 'Local', 'sonarqube-cli', 'bin', 'sonar.exe')
          : home.file('.local', 'share', 'sonarqube-cli', 'bin', 'sonar');
        const download = home.file('download');
        const calls = home.file('calls.jsonl');
        installRecordingStub(
          dest.path,
          { invocationsFile: calls.path, fallback: { exitCode } },
          { linkBinary: true },
        );
        renameSync(dest.path, download.path);
        if (updating) writeFileSync(dest.path, 'old binary');

        const result = Bun.spawnSync(installerCommand(installer, home.file(installer).path), {
          env: {
            PATH: process.env.PATH,
            ...(IS_WINDOWS
              ? {
                  SystemRoot: process.env.SystemRoot,
                  PATHEXT: '.EXE',
                  TEMP: home.path,
                  TMP: home.path,
                }
              : { PROFILE: '/dev/null', TMPDIR: home.path }),
            ...buildHomeEnv(home.path),
            ...ISOLATED_CLI_SPAWN_ENV,
            ARTIFACTORY_ACCESS_TOKEN: 'test-token',
            DOWNLOAD: download.path,
          },
        });

        const output = result.stdout.toString() + result.stderr.toString();
        expect(result.exitCode, output).toBe(0);
        expect(dest.exists()).toBe(true);
        expect(output).toContain('Installation complete!');
        expect(output.includes('Could not run post-update actions.'), output).toBe(exitCode !== 0);
        if (updating) {
          expect(calls.asJson()).toEqual({ argv: ['update', '--post-update'] });
        } else {
          expect(calls.exists()).toBe(false);
        }
      },
      15000,
    );
  });
}
