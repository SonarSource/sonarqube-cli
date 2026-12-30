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

// Real-network tests for install scripts — validates URL path structure on binaries.sonarsource.com

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from 'bun:test';

import { fetchLatestVersion, fetchText } from '@/core/update/check.ts';
import { Version } from '@/core/version.ts';

import { ISOLATED_CLI_SPAWN_ENV } from '../_common/isolated-cli-env.js';

// PowerShell cold-start in afterEach needs more than the default 5s hook timeout
setDefaultTimeout(30_000);

const scriptDir = join(import.meta.dir, '../../user-scripts');
const isWindows = process.platform === 'win32';

describe.if(!isWindows)('install.sh (network)', () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'sonar-install-test-'));
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
  });

  it(
    'downloads and installs sonar CLI binary on Unix',
    () => {
      const scriptPath = join(scriptDir, 'install.sh');

      const proc = Bun.spawnSync(['bash', scriptPath], {
        env: { HOME: tempHome, PATH: process.env.PATH! },
      });

      const installStderr = new TextDecoder().decode(proc.stderr);
      expect(proc.exitCode, `install.sh failed:\n${installStderr}`).toBe(0);

      const binaryPath = join(tempHome, '.local/share/sonarqube-cli/bin/sonar');
      expect(existsSync(binaryPath)).toBe(true);

      // This spawn bypasses the harness, so ISOLATED_CLI_SPAWN_ENV is the only thing keeping
      // a real CLI binary from transmitting telemetry.
      const helpProc = Bun.spawnSync([binaryPath, '--help'], {
        env: { HOME: tempHome, PATH: process.env.PATH!, ...ISOLATED_CLI_SPAWN_ENV },
      });
      const helpOutput = new TextDecoder().decode(helpProc.stdout);
      expect(helpProc.exitCode).toBe(0);
      expect(helpOutput).toContain('sonar');
    },
    { timeout: 120_000 },
  );
});

function removeFromUserPath(dir: string) {
  const escaped = dir.replace(/'/g, "''");
  Bun.spawnSync([
    'powershell',
    '-NoProfile',
    '-Command',
    `$p = [Environment]::GetEnvironmentVariable('PATH','User'); if ($p) { $entries = ($p -split ';') | Where-Object { $_ -ne '${escaped}' }; [Environment]::SetEnvironmentVariable('PATH', ($entries -join ';'), 'User') }`,
  ]);
}

describe.if(isWindows)('install.ps1 (network)', () => {
  let tempLocalAppData: string;
  let installDir: string;

  beforeEach(() => {
    tempLocalAppData = mkdtempSync(join(tmpdir(), 'sonar-install-test-'));
    installDir = join(tempLocalAppData, 'sonarqube-cli', 'bin');
  });

  afterEach(() => {
    removeFromUserPath(installDir);
    rmSync(tempLocalAppData, { recursive: true, force: true });
  });

  it(
    'downloads and installs sonar CLI binary on Windows',
    () => {
      const scriptPath = join(scriptDir, 'install.ps1');

      const proc = Bun.spawnSync(
        ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        {
          env: { ...process.env, LOCALAPPDATA: tempLocalAppData },
        },
      );

      const installStderr = new TextDecoder().decode(proc.stderr);
      expect(proc.exitCode, `install.ps1 failed:\n${installStderr}`).toBe(0);

      const binaryPath = join(installDir, 'sonar.exe');
      expect(existsSync(binaryPath)).toBe(true);

      // As above: ISOLATED_CLI_SPAWN_ENV is the only thing keeping this spawn from
      // transmitting telemetry.
      const helpProc = Bun.spawnSync([binaryPath, '--help'], {
        env: { ...process.env, LOCALAPPDATA: tempLocalAppData, ...ISOLATED_CLI_SPAWN_ENV },
      });
      const helpOutput = new TextDecoder().decode(helpProc.stdout);
      expect(helpProc.exitCode).toBe(0);
      expect(helpOutput).toContain('sonar');
    },
    { timeout: 240_000 },
  );
});

interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
}

async function resolveUpgradeVersions() {
  const releasesFile = process.env.SONAR_CLI_E2E_RELEASES_FILE;
  const [stable, releasesJson] = await Promise.all([
    fetchLatestVersion(15_000),
    releasesFile
      ? Bun.file(releasesFile).text()
      : fetchText(
          'https://api.github.com/repos/SonarSource/sonarqube-cli/releases?per_page=100',
          'CLI releases from GitHub',
          15_000,
        ),
  ]);
  const latest = new Version(stable).noBuild;
  const releases = JSON.parse(releasesJson) as GitHubRelease[];
  if (!Array.isArray(releases)) throw new Error('Expected a list of CLI releases from GitHub');
  let previous: Version | undefined;
  for (const { tag_name: tag, draft, prerelease } of releases) {
    // Only numeric release tags can be embedded in the temporary shell script.
    if (draft || prerelease || typeof tag !== 'string' || !/^\d+\.\d+\.\d+\.\d+$/.test(tag))
      continue;
    const candidate = new Version(tag);
    // The CLI ignores build numbers when deciding whether to update.
    if (latest.isNewerThan(candidate.noBuild) && (!previous || candidate.isNewerThan(previous))) {
      previous = candidate;
    }
  }
  if (!previous) throw new Error(`No stable GitHub release found before ${stable}`);
  return { previous, latest };
}

const installerName = isWindows ? 'install.ps1' : 'install.sh';

// Pin only the temporary installer copy. The updater must still resolve the live stable release.
function installPreviousRelease(
  home: string,
  env: Record<string, string>,
  previousRelease: string,
) {
  const script = join(home, installerName);
  const source = readFileSync(join(scriptDir, installerName), 'utf8');
  const pinned = isWindows
    ? source.replace(
        '$SonarVersion = Resolve-LatestVersion',
        `$SonarVersion = "${previousRelease}"`,
      )
    : source.replace('version="$(resolve_latest_version)"', `version="${previousRelease}"`);
  expect(pinned).not.toBe(source);
  writeFileSync(script, pinned);
  const command = isWindows
    ? ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script]
    : ['bash', script];
  const result = Bun.spawnSync(command, { env });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
}

function closeUpdateWindow(home: string) {
  // The Windows updater leaves a -NoExit PowerShell window open after installation.
  const result = Bun.spawnSync(
    [
      'powershell',
      '-NoProfile',
      '-Command',
      `
    $ErrorActionPreference = 'Stop'
    Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
      Where-Object { $_.CommandLine -like '*-NoExit*' -and $_.CommandLine.IndexOf($env:UPDATE_DIR, [StringComparison]::OrdinalIgnoreCase) -ge 0 } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  `,
    ],
    { env: { ...process.env, UPDATE_DIR: home } },
  );
  if (result.exitCode !== 0) console.warn(result.stderr.toString());
}

async function waitForWindowsInstaller(home: string) {
  // The CLI writes the script before spawning PowerShell, which deletes it after installation.
  const deadline = Date.now() + 180_000;
  while (
    readdirSync(home).some((file) => file.startsWith('sonar-update-') && file.endsWith('.ps1'))
  ) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the Windows update script');
    await Bun.sleep(500);
  }
}

async function runUpdate(binary: string, env: Record<string, string>, installer?: string) {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (!installer || path !== `/${installer}`) return new Response('Not found', { status: 404 });
      return new Response(Bun.file(join(scriptDir, installer)));
    },
  });
  try {
    // Keep the event loop free to serve the checkout's installer to the released CLI.
    const child = Bun.spawn([binary, 'update'], {
      env: { ...env, SONARQUBE_CLI_UPDATE_SCRIPT_BASE_URL: server.url.origin },
      cwd: tmpdir(),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    return { exitCode, output: stdout + stderr, requests };
  } finally {
    await server.stop(true);
  }
}

describe('previous CLI release (network)', () => {
  let previous: Version;
  let latest: Version;
  let home: string;
  let bin: string;
  let binary: string;
  let env: Record<string, string>;
  const executable = isWindows ? 'sonar.exe' : 'sonar';

  beforeAll(async () => {
    ({ previous, latest } = await resolveUpgradeVersions());
  }, 30_000);

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sonar-upgrade-'));
    bin = join(home, isWindows ? 'sonarqube-cli/bin' : '.local/share/sonarqube-cli/bin');
    binary = join(bin, executable);
    env = {
      ...(isWindows
        ? { ...process.env, LOCALAPPDATA: home, USERPROFILE: home, TEMP: home, TMP: home }
        : {}),
      HOME: home,
      PATH: process.env.PATH!,
      SONAR_USER_HOME: join(home, '.sonar'),
      ...ISOLATED_CLI_SPAWN_ENV,
    };
    installPreviousRelease(home, env, previous.text);
    expect(run(binary, '--version')).toBe(previous.noBuild.text);
  }, 240_000);

  afterEach(() => {
    if (isWindows) removeFromUserPath(bin);
    rmSync(home, { recursive: true, force: true });
  });

  function run(path: string, ...args: string[]) {
    const result = Bun.spawnSync([path, ...args], { env, cwd: tmpdir() });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  }

  it('updates to stable using the installer from this checkout', async () => {
    try {
      const { exitCode, output, requests } = await runUpdate(binary, env, installerName);
      expect(exitCode, output).toBe(0);
      expect(requests).toEqual([`/${installerName}`]);
      if (isWindows) await waitForWindowsInstaller(home);
    } finally {
      if (isWindows) closeUpdateWindow(home);
    }
    const version = run(binary, '--version');
    // A release can be promoted while the previous binary is downloading.
    const target =
      version === latest.text ? latest : new Version(await fetchLatestVersion(15_000)).noBuild;
    expect(version).toBe(target.text);
    expect(version).not.toBe(previous.noBuild.text);
    expect(JSON.parse(run(binary, 'update', 'status', '--format', 'json'))).toMatchObject({
      currentVersion: version,
      latestVersion: version,
      upToDate: true,
    });
    expect(run(binary, '--help')).toContain('sonar');
  }, 420_000);

  it('refuses to update a managed installation without creating a second CLI', async () => {
    const managedDir = join(home, 'managed');
    mkdirSync(managedDir);
    const managed = join(managedDir, executable);
    renameSync(binary, managed);
    const { exitCode, output, requests } = await runUpdate(managed, env);
    expect(exitCode, output).not.toBe(0);
    expect(output).toContain('This CLI installation cannot be updated by sonar update.');
    expect(output).toContain('your organization');
    expect(requests).toEqual([]);
    expect(run(managed, '--version')).toBe(previous.noBuild.text);
    expect(existsSync(binary)).toBe(false);
  }, 60_000);
});
