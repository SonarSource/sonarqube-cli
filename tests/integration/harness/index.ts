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

// TestHarness — main entry point for integration tests

import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ENV_ORG, ENV_SERVER, ENV_TOKEN } from '@/core/auth/auth-resolver.ts';
import { ENV_DO_NOT_TRACK, ENV_SQAA_RETRY_BASE_DELAY_MS } from '@/core/config-constants.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';
import { ENV_TELEMETRY_EGRESS } from '@/core/telemetry/egress.ts';

import { applyIsolatedSpawnEnv } from '../../_common/isolated-cli-env.js';
import { getCliBinaryPath, runCliWithRealTty, type TtyResponse } from './cli-runner.js';
import { applyLoopbackSonarCloudEnvOverrides, inferRecordedCloudRegion } from './cloud-auth-url.js';
import { Dir } from './dir';
import { EnvironmentBuilder } from './environment-builder.js';
import { FakeBinariesServer, FakeBinariesServerBuilder } from './fake-binaries-server.js';
import { FakeGitHubServer, FakeGitHubServerBuilder } from './fake-github-server.js';
import { FakeGitLabServer, FakeGitLabServerBuilder } from './fake-gitlab-server.js';
import { FakeSentryServer } from './fake-sentry-server.ts';
import { FakeSonarQubeServer, FakeSonarQubeServerBuilder } from './fake-sonarqube-server.js';
import { FakeTelemetryServer } from './fake-telemetry-server.ts';
import { FakeUpdateScriptServer } from './fake-update-script-server.js';
import { File } from './file';
import { type InteractiveSession, startInteractiveSession } from './interactive-session.js';
import { buildHomeEnv, IS_WINDOWS } from './platform';
import { installRecordingStub } from './recording-stub.ts';
import type { CliResult, RunInteractiveOptions, RunOptions } from './types.js';

export { FakeGitHubServer, FakeGitHubServerBuilder } from './fake-github-server.js';
export { FakeGitLabServer, FakeGitLabServerBuilder } from './fake-gitlab-server.js';
export { FakeSonarQubeServer, FakeSonarQubeServerBuilder } from './fake-sonarqube-server.js';
export { InteractiveSession } from './interactive-session.js';
export { hookScriptName, hookScriptPath, IS_WINDOWS, normalizePath } from './platform';
export type { CliResult, RecordedRequest, RunInteractiveOptions } from './types.js';

const RM_BUDGET_MS = 2_000;
let agentCliStubDir: string | undefined;

function getAgentCliStubDir(): string {
  if (agentCliStubDir) return agentCliStubDir;
  const binDir = mkdtempSync(join(tmpdir(), 'sonar-agent-cli-stubs-'));
  // Reuse linked binaries across harnesses: copying Bun runtimes per test overwhelms Windows I/O.
  for (const command of ['claude', 'codex', 'copilot', 'agy', 'devin', 'pi', 'opencode']) {
    installRecordingStub(
      join(binDir, IS_WINDOWS ? `${command}.exe` : command),
      {
        invocationsFile: join(binDir, `${command}-invocations.jsonl`),
        agent: command,
      },
      { linkBinary: true },
    );
  }
  process.on('exit', () => {
    rmSync(binDir, { recursive: true, force: true, maxRetries: 2 });
  });
  agentCliStubDir = binDir;
  return binDir;
}

export class TestHarness {
  public readonly cwd: Dir;
  public readonly userHome: Dir;
  public readonly sonarUserHome: Dir;
  public readonly cliHome: Dir;
  public readonly stateJsonFile: File;
  public readonly keychainJsonFile: string;
  private readonly tempDir: Dir;
  private readonly servers: FakeSonarQubeServer[] = [];
  private readonly binariesServers: FakeBinariesServer[] = [];
  private readonly gitlabServers: FakeGitLabServer[] = [];
  private readonly githubServers: FakeGitHubServer[] = [];
  private readonly updateScriptServers: FakeUpdateScriptServer[] = [];
  private readonly sentryServers: FakeSentryServer[] = [];
  private readonly telemetryServers: FakeTelemetryServer[] = [];
  private _envBuilder?: EnvironmentBuilder;
  private systemEnvVars: Record<string, string> = {};
  private readonly sessions: InteractiveSession[] = [];

  private constructor(tempDir: string, homeName: string) {
    this.tempDir = new Dir(tempDir);
    this.cwd = this.tempDir.dir('cwd');
    this.userHome = this.tempDir.dir(homeName);
    this.sonarUserHome = this.userHome.dir('.sonar');
    this.cliHome = this.sonarUserHome.dir('sonarqube-cli');
    this.stateJsonFile = this.cliHome.file('state.json');
    this.keychainJsonFile = join(this.cliHome.path, 'keychain.json');
    for (const key of ['PATH', 'PATHEXT', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'TERM']) {
      const val = process.env[key];
      if (val !== undefined) this.systemEnvVars[key] = val;
    }
    // The CLI's git reaches local repositories only, never a real remote such as github.com.
    this.systemEnvVars['GIT_ALLOW_PROTOCOL'] = 'file';
  }

  static create(options: { homeName?: string } = {}): Promise<TestHarness> {
    const rawDir = join(tmpdir(), `sonar-cli-harness-${Date.now()}-${crypto.randomUUID()}`);
    mkdirSync(rawDir, { recursive: true });
    // Canonicalize with the same helper the CLI uses (canonicalizePath →
    // realpathSync.native), so the harness's paths match what production records
    // and resolves. This matters on two fronts:
    //   - macOS exposes $TMPDIR as `/var/folders/...`, a symlink to
    //     `/private/var/folders/...`, which realpath resolves.
    //   - Windows CI temp dirs contain an 8.3 short component (e.g. `RUNNER~1`);
    //     `.native` expands it to the long form (`runneradmin`) that `git` and
    //     `process.cwd()` report, so seeded/expected paths match the CLI's.
    const tempDir = canonicalizePath(rawDir);
    const harness = new TestHarness(tempDir, options.homeName ?? 'home');
    // Integration tests must never invoke real agent plugin installers from the host PATH.
    harness.systemEnvVars.PATH = harness.pathWith(
      [getAgentCliStubDir()],
      harness.systemEnvVars.PATH,
    );
    return Promise.resolve(harness);
  }

  /**
   * Returns the EnvironmentBuilder for this harness (lazily created, shared instance).
   * Configure it before calling run().
   */
  state(): EnvironmentBuilder {
    this._envBuilder ??= new EnvironmentBuilder();
    return this._envBuilder;
  }

  /**
   * Convenience: sets up both an active connection and a keychain token in one call.
   * Infers the connection type: 'cloud' when org is provided, 'on-premise' otherwise.
   * Equivalent to harness.state().withAuth(serverUrl, token, org).
   */
  withAuth(serverUrl: string, token: string, org?: string): this {
    this.state().withAuth(serverUrl, token, org);
    return this;
  }

  /**
   * Adds environment variables that will be set for every CLI invocation made
   * through this harness instance. Useful for opting whole test files into
   * test-only behavior (e.g., TTY-guard bypasses) without repeating extraEnv on
   * every `harness.run(...)` call.
   */
  withExtraEnv(env: Record<string, string>): this {
    Object.assign(this.systemEnvVars, env);
    return this;
  }

  withCliInPath(): this {
    const pathBinDir = join(this.userHome.path, '.local', 'bin');
    mkdirSync(pathBinDir, { recursive: true });
    const sonarAlias = join(pathBinDir, IS_WINDOWS ? 'sonar.exe' : 'sonar');
    copyFileSync(getCliBinaryPath(), sonarAlias);
    if (!IS_WINDOWS) {
      chmodSync(sonarAlias, 0o755);
    }
    this.systemEnvVars['PATH'] = this.pathWith([pathBinDir], this.systemEnvVars['PATH']);
    if (IS_WINDOWS) {
      this.systemEnvVars['PATHEXT'] = this.pathWith(['.EXE'], this.systemEnvVars['PATHEXT']);
    }
    return this;
  }

  installerManagedBinaryPath(): string {
    const installDir = IS_WINDOWS
      ? this.userHome.dir('AppData', 'Local', 'sonarqube-cli', 'bin')
      : this.userHome.dir('.local', 'share', 'sonarqube-cli', 'bin');
    mkdirSync(installDir.path, { recursive: true });
    const binaryPath = installDir.file(IS_WINDOWS ? 'sonar.exe' : 'sonar').path;
    copyFileSync(getCliBinaryPath(), binaryPath);
    if (!IS_WINDOWS) {
      chmodSync(binaryPath, 0o755);
    }
    return binaryPath;
  }

  private pathWith(extraDirs: string[], basePath: string | undefined): string {
    const pathSeparator = IS_WINDOWS ? ';' : ':';
    return [...extraDirs, basePath].filter(Boolean).join(pathSeparator);
  }

  /**
   * Convenience: resets the active connection and any seeded keychain tokens.
   * Equivalent to harness.state().clearAuth().
   */
  clearAuth(): this {
    this.state().clearAuth();
    return this;
  }

  /**
   * Creates a new FakeSonarQubeServerBuilder. Call .start() on the result to get a
   * running server. The server is stopped automatically when dispose() is called.
   */
  newFakeServer(): FakeSonarQubeServerBuilder & { start: () => Promise<FakeSonarQubeServer> } {
    const builder = new FakeSonarQubeServerBuilder();

    // Wrap start() to register the server for cleanup
    const originalStart = builder.start.bind(builder);
    builder.start = async () => {
      const server = await originalStart();
      this.servers.push(server);
      return server;
    };

    return builder;
  }

  /** Creates a fake GitLab server. Call .start() on the result; stopped automatically on dispose(). */
  newFakeGitLabServer(): FakeGitLabServerBuilder & {
    start: () => Promise<FakeGitLabServer>;
  } {
    const builder = new FakeGitLabServerBuilder();
    const originalStart = builder.start.bind(builder);
    builder.start = async () => {
      const server = await originalStart();
      this.gitlabServers.push(server);
      return server;
    };
    return builder;
  }

  newFakeGitHubServer(): FakeGitHubServerBuilder {
    const builder = new FakeGitHubServerBuilder();
    const originalStart = builder.start.bind(builder);
    builder.start = async () => {
      const server = await originalStart();
      this.githubServers.push(server);
      return server;
    };
    return builder;
  }

  /**
   * Creates a new FakeBinariesServerBuilder. Call .start() on the result to get a
   * running server. The server serves the mock sonar-secrets binary for any request
   * and records all requests. It is stopped automatically when dispose() is called.
   */
  newFakeBinariesServer(): FakeBinariesServerBuilder & {
    start: () => Promise<FakeBinariesServer>;
  } {
    const builder = new FakeBinariesServerBuilder();

    const originalStart = builder.start.bind(builder);
    builder.start = async () => {
      const server = await originalStart();
      this.binariesServers.push(server);
      return server;
    };

    return builder;
  }

  /**
   * Creates a fake update script server that returns an install script payload.
   * Use this to exercise installer-script downloads without hitting GitHub.
   * The server is stopped automatically when dispose() is called.
   */
  newFakeUpdateScriptServer(version: string): FakeUpdateScriptServer {
    const server = new FakeUpdateScriptServer(version).start();
    this.updateScriptServers.push(server);
    return server;
  }

  /** Starts a fake Sentry that receives the errors of every later run. Stopped on dispose(). */
  newFakeSentryServer(): FakeSentryServer {
    const server = new FakeSentryServer();
    this.sentryServers.push(server);
    this.state().withTelemetryEnabled();
    return server;
  }

  /** Starts a fake backend that receives the telemetry of every later run. Stopped on dispose(). */
  newFakeTelemetryServer(): FakeTelemetryServer {
    const server = new FakeTelemetryServer();
    this.telemetryServers.push(server);
    this.state().withTelemetryEnabled();
    return server;
  }

  /**
   * Runs the CLI to completion with no stdin.
   *
   * Before spawning, applies the configured environment (writes state.json + seeds tokens).
   * Sets SONARQUBE_CLI_KEYCHAIN_FILE so the CLI uses the file-based keychain backend,
   * avoiding OS credential store access and macOS keychain prompts.
   *
   * Same process as `runInteractive()`, finished immediately. Use `runInteractive()`
   * when the command needs stdin.
   */
  async run(command: string, options?: RunOptions): Promise<CliResult> {
    const session = this.runInteractive(command, options);
    try {
      return await session.waitFinish();
    } finally {
      this.dropSession(session);
    }
  }

  /** Runs the CLI on a real pty so `process.stdin.isTTY` is true; guard with `it.skipIf(IS_WINDOWS)`. */
  async runWithRealTty(
    command: string,
    options?: RunOptions & { responses?: TtyResponse[] },
  ): Promise<CliResult> {
    return runCliWithRealTty(command, this.env(options), {
      cwd: options?.cwd ?? this.cwd.path,
      timeoutMs: options?.timeoutMs,
      responses: options?.responses,
    });
  }

  /**
   * Dump stdin on a session and wait for exit. Use `waitText` + keystrokes for prompts.
   */
  async runWithStdin(
    command: string,
    stdin: string,
    options?: RunInteractiveOptions,
  ): Promise<CliResult> {
    const session = this.runInteractive(command, options);
    try {
      session.write(stdin);
      return await session.waitFinish();
    } finally {
      this.dropSession(session);
    }
  }

  /**
   * Spawns the CLI and returns a session the test drives prompt-by-prompt.
   * Use `run()` when the command is non-interactive. Drive stdin through the session
   * (`runWithStdin` for dump-all, or `waitText` + keys for prompts).
   */
  runInteractive(command: string, options?: RunInteractiveOptions): InteractiveSession {
    const session = startInteractiveSession(command, this.env(options), {
      cwd: options?.cwd ?? this.cwd.path,
      timeoutMs: options?.timeoutMs,
      waitTimeoutMs: options?.waitTimeoutMs,
      binaryPath: options?.binaryPath,
      browserToken: options?.browserToken,
      browserTokenName: options?.browserTokenName,
    });
    this.sessions.push(session);
    return session;
  }

  /**
   * Builds the environment used to run the CLI from this harness.
   */
  env(options?: Pick<RunOptions, 'extraEnv'>): Record<string, string> {
    if (this._envBuilder) {
      this._envBuilder.writeTo(this.cliHome.path, this.keychainJsonFile);
    } else if (!existsSync(this.stateJsonFile.path)) {
      new EnvironmentBuilder().writeTo(this.cliHome.path, this.keychainJsonFile);
    }
    const builderExtraEnv = this._envBuilder?.getExtraEnv() ?? {};

    const activeBinariesServer = this.binariesServers.at(-1);
    const fakeBinariesEnv: Record<string, string> = activeBinariesServer
      ? { SONARQUBE_CLI_BINARIES_URL: activeBinariesServer.baseUrl() }
      : {};

    const activeFakeServer = this.servers.at(-1);
    const fakeSonarcloudEnv: Record<string, string> = {};
    if (activeFakeServer && !this._envBuilder?.usesLoopbackCloudAuth()) {
      fakeSonarcloudEnv.SONARQUBE_CLI_SONARCLOUD_API_URL = activeFakeServer.baseUrl();
      if (activeFakeServer.impersonatesSonarCloud()) {
        fakeSonarcloudEnv.SONARQUBE_CLI_SONARCLOUD_URL = activeFakeServer.baseUrl();
      }
    }

    const activeUpdateServer = this.updateScriptServers.at(-1);
    const fakeUpdateScriptEnv: Record<string, string> = activeUpdateServer
      ? { SONARQUBE_CLI_UPDATE_SCRIPT_BASE_URL: activeUpdateServer.baseUrl() }
      : {};

    const activeSentryServer = this.sentryServers.at(-1);
    const fakeSentryEnv: Record<string, string> = activeSentryServer
      ? { [ENV_TELEMETRY_EGRESS]: activeSentryServer.egress() }
      : {};

    const activeTelemetryServer = this.telemetryServers.at(-1);
    const fakeTelemetryEnv: Record<string, string> = activeTelemetryServer
      ? { [ENV_TELEMETRY_EGRESS]: activeTelemetryServer.egress() }
      : {};

    const composed: Record<string, string> = {
      ...this.systemEnvVars,
      ...builderExtraEnv,
      ...fakeBinariesEnv,
      ...fakeSonarcloudEnv,
      ...fakeUpdateScriptEnv,
      ...fakeSentryEnv,
      ...fakeTelemetryEnv,
      SONARQUBE_CLI_KEYCHAIN_FILE: this.keychainJsonFile,
      CI: 'true',
      SONARQUBE_CLI_DISABLE_BROWSER: 'true',
      [ENV_SQAA_RETRY_BASE_DELAY_MS]: '0',
      ...options?.extraEnv,
      ...buildHomeEnv(this.userHome.path),
    };

    // Prepend docker mock bin dir to the fully-composed PATH so it doesn't
    // clobber any PATH already set by withCliInPath().
    const dockerBin = this._envBuilder?.dockerMockBinDir;
    if (dockerBin) {
      composed.PATH = `${dockerBin}:${composed.PATH ?? process.env.PATH ?? ''}`;
    }

    // withTelemetryEnabled() re-enables consent so the events sink is written. Egress stays
    // severed either way: applyIsolatedSpawnEnv never lets a spawn reach production.
    if (this._envBuilder?.telemetryEnabled) {
      composed[ENV_DO_NOT_TRACK] = '0';
    }

    const regionHint = inferRecordedCloudRegion(composed);
    const loopbackCloudFromState =
      activeFakeServer?.baseUrl() ?? this._envBuilder?.loopbackCloudAuthServerUrl();
    if (loopbackCloudFromState && this._envBuilder?.usesLoopbackCloudAuth()) {
      applyLoopbackSonarCloudEnvOverrides(composed, loopbackCloudFromState, regionHint);
    }
    const envServer = composed[ENV_SERVER];
    if (composed[ENV_TOKEN] && composed[ENV_ORG] && envServer) {
      applyLoopbackSonarCloudEnvOverrides(composed, envServer, regionHint);
    }

    return applyIsolatedSpawnEnv(composed);
  }

  private dropSession(session: InteractiveSession): void {
    const index = this.sessions.indexOf(session);
    if (index >= 0) {
      this.sessions.splice(index, 1);
    }
  }

  /**
   * Stops all fake servers and removes the temporary directory.
   */
  async dispose(): Promise<void> {
    for (const session of this.sessions) {
      session.kill();
    }
    await Promise.all(this.sessions.map((session) => session.waitFinish().catch(() => undefined)));

    await Promise.all(
      [...this.servers, ...this.binariesServers, ...this.gitlabServers, ...this.githubServers].map(
        (s) =>
          s.stop().catch(() => {
            /* ignore stop errors */
          }),
      ),
    );
    await Promise.all(
      [...this.updateScriptServers, ...this.sentryServers, ...this.telemetryServers].map((s) =>
        s.stop().catch(() => {}),
      ),
    );

    await this.removeTempDir();
  }

  // Windows DeleteFile on a just-run CAG/secrets PE can block 6–8s, past Bun's 5s
  // afterEach budget. Wait at most 2s and let rm finish in the background (OS temp).
  private async removeTempDir(): Promise<void> {
    const removal = rm(this.tempDir.path, {
      recursive: true,
      force: true,
      maxRetries: IS_WINDOWS ? 15 : 5,
      retryDelay: IS_WINDOWS ? 200 : 100,
    }).catch(() => {
      /* best-effort: temp dirs are cleaned up by the OS */
    });

    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      removal,
      new Promise<void>((resolve) => {
        budgetTimer = setTimeout(resolve, RM_BUDGET_MS);
      }),
    ]);
    if (budgetTimer !== undefined) {
      clearTimeout(budgetTimer);
    }
  }
}
