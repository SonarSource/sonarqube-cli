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

// Declarative builder for the isolated test environment: state.json + binary setup

import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import {
  A3S_ALLOW_CHANGED_LINES_ANALYSIS_FLAG,
  A3S_ALLOW_LOCAL_CONTEXT_FLAG,
} from '@/commands/analyze/sqaa-backend.ts';
import { CONTEXT_AUGMENTATION_FEATURE_ID } from '@/commands/integrate/_common/features/context-augmentation-feature.ts';
import { SQAA_HOOK_FEATURE_ID } from '@/commands/integrate/_common/features/sqaa-instructions-feature.ts';
import { CLAUDE_INTEGRATION_ID } from '@/commands/integrate/claude/declaration.ts';
import type { IntegrationDeclaration } from '@/core/framework/features';
import { recordInstalledFeature } from '@/core/framework/features/installation-recorder.ts';
import { isFeatureContainer } from '@/core/framework/features/types.ts';
import { detectPlatform } from '@/core/host/environment/platform-detector.ts';
import {
  type BinarySpec,
  buildLocalBinaryName,
  resolveBinaryArtifact,
} from '@/core/host/install/binary.ts';
import { buildLocalCagBinaryName } from '@/core/host/install/context-augmentation.ts';
import { CONTEXT_AUGMENTATION_BINARY_NAME } from '@/core/host/install/install-types.ts';
import { SCA_SCANNER_SPEC } from '@/core/host/install/sca-scanner.ts';
import { SECRETS_SPEC } from '@/core/host/install/secrets.ts';
import { SONAR_CONTEXT_AUGMENTATION_VERSION } from '@/core/host/install/signatures.ts';
import { generateKeychainAccount } from '@/core/host/keychain.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';
import { parseProperties, setProperty } from '@/core/io/properties.ts';
import { identityCacheKey } from '@/core/launch-darkly/cache.ts';
import { LAUNCHDARKLY_CLIENT_SIDE_IDS } from '@/core/launch-darkly/index.ts';
import type {
  CliState,
  InstalledIntegration,
  InstalledIntegrationDependency,
  IntegrationScope,
  KnownServerProjectMapping,
} from '@/core/state/state.ts';
import { getDefaultState } from '@/core/state/state.ts';

import { DEPENDENCY_ARTIFACTS_DIR } from '../../../build-scripts/dependency-artifacts-path.js';
import { version as CURRENT_CLI_VERSION } from '../../../package.json';
import { FakeConsole } from '../../_common/fake-console.ts';
import { isLoopbackTestServerUrl } from './cloud-auth-url.js';
import { IS_WINDOWS } from './platform';
import {
  installRecordingStub,
  SCA_SCANNER_INVOCATIONS_FILE,
  SECRETS_INVOCATIONS_FILE,
  type StubResponse,
} from './recording-stub.ts';

export function resolveBinaryFixturePath(fixture: BinarySpec): string {
  const { filename } = resolveBinaryArtifact(fixture, detectPlatform());
  return join(DEPENDENCY_ARTIFACTS_DIR, filename);
}

interface SqaaFeatureConfig {
  projectRoot: string;
  projectKey: string;
  orgKey?: string;
  serverUrl?: string;
  targetRoot?: string;
  repoRoot?: string;
  featureId?: string;
}

interface ContextAugmentationSkillConfig {
  projectRoot: string;
  projectKey: string;
  orgKey?: string;
  serverUrl?: string;
  scaEnabled?: boolean;
}

function getOrCreateClaudeIntegration(state: CliState): InstalledIntegration {
  const timestamp = new Date().toISOString();
  let integration = state.integrations.installed.find(
    (entry) => entry.integrationId === CLAUDE_INTEGRATION_ID,
  );
  if (!integration) {
    integration = {
      id: randomUUID(),
      integrationId: CLAUDE_INTEGRATION_ID,
      installedByCliVersion: 'integration-test',
      installedAt: timestamp,
      updatedByCliVersion: 'integration-test',
      updatedAt: timestamp,
      features: [],
    };
    state.integrations.installed.push(integration);
  }
  return integration;
}

function recordContextAugmentationFeature(
  state: CliState,
  args: {
    projectRoot: string;
    projectKey: string;
    orgKey?: string;
    serverUrl?: string;
    scaEnabled: boolean;
  },
): void {
  const integration = getOrCreateClaudeIntegration(state);
  const timestamp = integration.installedAt;

  integration.features.push({
    featureId: CONTEXT_AUGMENTATION_FEATURE_ID,
    scope: 'project',
    targetRoot: args.projectRoot,
    installedByCliVersion: 'integration-test',
    installedAt: timestamp,
    updatedByCliVersion: 'integration-test',
    updatedAt: timestamp,
    dependencies: [{ id: CONTEXT_AUGMENTATION_BINARY_NAME }],
    resources: [],
    operations: [],
    attrs: {
      orgKey: args.orgKey ?? null,
      projectKey: args.projectKey,
      scaEnabled: args.scaEnabled,
      serverUrl: args.serverUrl ?? null,
    },
  });
}

function recordSqaaHookFeature(
  state: CliState,
  args: {
    projectRoot: string;
    projectKey: string;
    orgKey?: string;
    serverUrl?: string;
    targetRoot?: string;
    repoRoot?: string;
    /** Agents that deliver SQAA through Vortex record the container instead. */
    featureId?: string;
  },
): void {
  const integration = getOrCreateClaudeIntegration(state);
  const timestamp = integration.installedAt;

  integration.features.push({
    featureId: args.featureId ?? SQAA_HOOK_FEATURE_ID,
    scope: 'project',
    targetRoot: args.targetRoot ?? args.projectRoot,
    installedByCliVersion: 'integration-test',
    installedAt: timestamp,
    updatedByCliVersion: 'integration-test',
    updatedAt: timestamp,
    dependencies: [],
    resources: [],
    operations: [],
    attrs: {
      orgKey: args.orgKey ?? null,
      projectKey: args.projectKey,
      serverUrl: args.serverUrl ?? null,
      ...(args.repoRoot ? { repoRoot: args.repoRoot } : {}),
    },
  });
}

/** The organization UUID v4 the active connection carries once {@link EnvironmentBuilder.withFeatureFlags} is used. */
export const FEATURE_FLAG_ORGANIZATION_UUID = '6f1c1b6e-1d1a-4b7e-9a51-3c2f0e7a9b10';
const FEATURE_FLAG_USER_UUID = 'c3a7e0f4-5b2d-4e8a-8f6c-1d9b2a4e7c35';

export class EnvironmentBuilder {
  private activeConnectionUrl?: string;
  private activeConnectionType: 'cloud' | 'on-premise' = 'on-premise';
  private activeConnectionOrgKey?: string;
  private activeConnectionTokenName?: string;
  private activeConnectionUserUuid?: string | null;
  private _installSecretsBinary = false;
  private _installCagBinary = false;
  private _cagInitExitCode = 0;
  private _cagPrintSkillExitCode = 0;
  private _cagPrintSkillEmpty = false;
  private _cagSessionContextExitCode = 0;
  private _cagSnapshotDelayMs = 0;
  private _cagSessionContextStdout?: string;
  private _cagStopAllExitCode = 0;
  private _cagSentinelPath?: string;
  private _cagStdoutLine?: string;
  private _cagStderrLine?: string;
  private _cagAnalyzeStdout?: string;
  private _cagAnalyzeExitCode = 0;
  private _featureFlags?: Record<string, boolean>;
  private _installScaScannerBinary = false;
  private _recordSecretsInvocations = false;
  private _secretsStubResponse?: StubResponse;
  private _scaScannerStubManifests?: string[];
  private _rawStateJson?: string;
  private _cliVersion?: string;
  private _telemetryEnabled = false;
  private _statsDisabled = false;
  private _dockerMockRunning?: boolean;
  private _dockerMockInfoExitCode = 0;
  private _dockerMockBinDir?: string;
  private readonly keychainTokens: Array<{ account: string; token: string }> = [];
  private readonly sqaaFeatures: SqaaFeatureConfig[] = [];
  private readonly contextAugmentationSkills: ContextAugmentationSkillConfig[] = [];
  private readonly installedFeatureSeeds: Array<(state: CliState) => void> = [];
  private readonly knownServerProjectMappings: KnownServerProjectMapping[] = [];

  withActiveConnection(
    url: string,
    type: 'cloud' | 'on-premise' = 'on-premise',
    orgKey?: string,
  ): this {
    this.activeConnectionUrl = url;
    this.activeConnectionType = type;
    this.activeConnectionOrgKey = orgKey;
    return this;
  }

  /**
   * Sets the server-generated token name on the active connection. Reflects
   * the value populated by the browser-based OAuth flow (see `AuthConnection.tokenName`).
   * Must be called after `withActiveConnection(...)`.
   */
  withTokenName(tokenName: string): this {
    this.activeConnectionTokenName = tokenName;
    return this;
  }

  /** Must be called after `withActiveConnection(...)`. */
  withConnectionUserUuid(userUuid: string | null): this {
    this.activeConnectionUserUuid = userUuid;
    return this;
  }

  /**
   * Convenience: sets up both an active connection and a keychain token in one call.
   * Infers the connection type: 'cloud' when org is provided, 'on-premise' otherwise.
   */
  withAuth(serverUrl: string, token: string, org?: string): this {
    return this.withActiveConnection(
      serverUrl,
      org ? 'cloud' : 'on-premise',
      org,
    ).withKeychainToken(serverUrl, token);
  }

  /** Seeded Cloud auth on a loopback fake (needs SONARQUBE_CLI_SONARCLOUD_* URL overrides). */
  usesLoopbackCloudAuth(): boolean {
    if (this.activeConnectionType !== 'cloud' || !this.activeConnectionUrl) {
      return false;
    }
    return isLoopbackTestServerUrl(this.activeConnectionUrl);
  }

  loopbackCloudAuthServerUrl(): string | undefined {
    return this.usesLoopbackCloudAuth() ? this.activeConnectionUrl : undefined;
  }

  /**
   * Resets the active connection and any seeded keychain tokens. Use to undo
   * a previously-configured `withAuth(...)` (e.g. when the outer `beforeEach`
   * authenticates by default and a single test wants to exercise the
   * unauthenticated path).
   */
  clearAuth(): this {
    this.activeConnectionUrl = undefined;
    this.activeConnectionType = 'on-premise';
    this.activeConnectionOrgKey = undefined;
    this.activeConnectionTokenName = undefined;
    this.activeConnectionUserUuid = undefined;
    this.keychainTokens.length = 0;
    return this;
  }

  /**
   * Ensures sonar-secrets is available inside the isolated test environment.
   * Copies the mock binary from tests/integration/resources/dependency-artifacts/
   * into <tempDir>/bin/sonar-secrets.
   */
  withSecretsBinaryInstalled(): this {
    this._installSecretsBinary = true;
    return this;
  }

  /**
   * Like withSecretsBinaryInstalled(), but sonar-secrets is a recording stub that runs the real binary: every run's
   * argv is appended to <cliHome>/secrets-invocations.jsonl, read back with `readSecretsScanArgvs()`.
   */
  withRecordedSecretsBinaryInstalled(): this {
    this._installSecretsBinary = true;
    this._recordSecretsInvocations = true;
    return this;
  }

  /**
   * Installs a recording stub as sonar-secrets that answers every scan with `response` instead of running the real
   * binary, for outputs the real one cannot be made to produce (e.g. a crash). `--version` still succeeds.
   */
  withSecretsBinaryResponding(response: StubResponse): this {
    this._installSecretsBinary = true;
    this._secretsStubResponse = response;
    return this;
  }

  /**
   * Installs the pre-compiled CAG stub binary (built by
   * `bun run pretest:integration`) into <cliHome>/bin so the `sonar context`
   * passthrough and the integrate-flow CAG step can run without a real CAG
   * binary. Uses a real native executable rather than a shell/CMD script so
   * Windows can spawn it as a PE.
   *
   * Each invocation appends one JSON line (argv + selected env vars) to
   * <cliHome>/cag-invocations.jsonl, which tests can read back to assert
   * the wrapper invoked the binary as expected. Per-subcommand exit codes
   * are passed to the stub via env vars; see `getExtraEnv()`.
   */
  withContextAugmentationBinaryInstalled(
    options: {
      initExitCode?: number;
      printSkillExitCode?: number;
      printSkillEmpty?: boolean;
      sessionContextExitCode?: number;
      /** How long `a3s session snapshot` runs before it is recorded, like a cold daemon start. */
      snapshotDelayMs?: number;
      sessionContextStdout?: string;
      stopAllExitCode?: number;
      stdoutLine?: string;
      stderrLine?: string;
      /** The document `analyze` writes to stdout. */
      analyzeStdout?: string;
      analyzeExitCode?: number;
    } = {},
  ): this {
    this._installCagBinary = true;
    this._cagInitExitCode = options.initExitCode ?? 0;
    this._cagPrintSkillExitCode = options.printSkillExitCode ?? 0;
    this._cagPrintSkillEmpty = options.printSkillEmpty ?? false;
    this._cagSessionContextExitCode = options.sessionContextExitCode ?? 0;
    this._cagSnapshotDelayMs = options.snapshotDelayMs ?? 0;
    this._cagSessionContextStdout = options.sessionContextStdout;
    this._cagStopAllExitCode = options.stopAllExitCode ?? 0;
    this._cagStdoutLine = options.stdoutLine;
    this._cagStderrLine = options.stderrLine;
    this._cagAnalyzeStdout = options.analyzeStdout;
    this._cagAnalyzeExitCode = options.analyzeExitCode ?? 0;
    return this;
  }

  /**
   * Seeds fresh LaunchDarkly decisions for the active SonarQube Cloud connection, so the CLI
   * evaluates `flags` without a network call; the Vortex analysis flags not named are off.
   * Must be called after `withActiveConnection(...)`.
   */
  withFeatureFlags(flags: Record<string, boolean>): this {
    this._featureFlags = {
      [A3S_ALLOW_CHANGED_LINES_ANALYSIS_FLAG]: false,
      [A3S_ALLOW_LOCAL_CONTEXT_FLAG]: false,
      ...flags,
    };
    return this;
  }

  /**
   * Ensures sca-scanner-cli is available inside the isolated test environment.
   * Copies the cached binary from tests/integration/resources/dependency-artifacts/
   * into <tempDir>/bin/ and records it in state.dependencies.installed.
   */
  withScaScannerBinaryInstalled(): this {
    this._installScaScannerBinary = true;
    return this;
  }

  /**
   * Installs a recording stub as sca-scanner-cli: `discover-manifests` reports `manifests`, and every other
   * subcommand fails, so a run gets as far as the manifest secrets check without an SCA backend. Each argv is
   * appended to <cliHome>/sca-scanner-invocations.jsonl.
   */
  withScaScannerStubDiscovering(manifests: string[]): this {
    this._installScaScannerBinary = true;
    this._scaScannerStubManifests = manifests;
    return this;
  }

  /**
   * Returns env vars the harness should merge into every CLI invocation.
   * Currently used to parameterize the CAG stub binary (sentinel path +
   * per-subcommand exit codes). Populated after `writeTo()` runs because the
   * sentinel path depends on the harness's cliHome.
   */
  getExtraEnv(): Record<string, string> {
    const env: Record<string, string> = {};

    if (this._installCagBinary && this._cagSentinelPath) {
      env.CAG_STUB_SENTINEL = this._cagSentinelPath;
      env.CAG_STUB_INIT_EXIT = String(this._cagInitExitCode);
      env.CAG_STUB_PRINT_SKILL_EXIT = String(this._cagPrintSkillExitCode);
      env.CAG_STUB_SESSION_CONTEXT_EXIT = String(this._cagSessionContextExitCode);
      env.CAG_STUB_SNAPSHOT_DELAY_MS = String(this._cagSnapshotDelayMs);
      env.CAG_STUB_STOP_ALL_EXIT = String(this._cagStopAllExitCode);
      if (this._cagSessionContextStdout !== undefined) {
        env.CAG_STUB_SESSION_CONTEXT_STDOUT = this._cagSessionContextStdout;
      }
      if (this._cagStdoutLine !== undefined) env.CAG_STUB_STDOUT_LINE = this._cagStdoutLine;
      if (this._cagStderrLine !== undefined) env.CAG_STUB_STDERR_LINE = this._cagStderrLine;
      if (this._cagAnalyzeStdout !== undefined) {
        env.CAG_STUB_ANALYZE_STDOUT = this._cagAnalyzeStdout;
      }
      env.CAG_STUB_ANALYZE_EXIT = String(this._cagAnalyzeExitCode);
    }

    if (this._cagPrintSkillEmpty) env.CAG_STUB_PRINT_SKILL_EMPTY = '1';

    return env;
  }

  /** Docker mock bin dir to prepend to PATH; set after writeTo() runs. */
  get dockerMockBinDir(): string | undefined {
    return this._dockerMockBinDir;
  }

  get telemetryEnabled(): boolean {
    return this._telemetryEnabled;
  }

  /**
   * Stores a token in the file-based keychain when writeTo() is called.
   */
  withKeychainToken(serverURL: string, token: string): this {
    this.keychainTokens.push({ account: generateKeychainAccount(serverURL), token });
    return this;
  }

  /**
   * Stores a token under the `hostname:org` account an older CLI used, to exercise the
   * post-update move to the server-only account.
   */
  withLegacyKeychainToken(serverURL: string, token: string, org: string): this {
    this.keychainTokens.push({ account: `${new URL(serverURL).hostname}:${org}`, token });
    return this;
  }

  /** Records an older CLI version in state, so the first run executes the post-update actions. */
  withCliVersion(version: string): this {
    this._cliVersion = version;
    return this;
  }

  /**
   * Write a raw JSON string as state.json instead of building state from the builder fields.
   * Use this to simulate state files written by older CLI versions.
   */
  withRawState(json: string): this {
    this._rawStateJson = json;
    return this;
  }

  /**
   * Enables telemetry in the generated config (off by default for integration tests).
   * Use when a test needs to assert telemetry side effects such as telemetry-events.ndjson.
   *
   * Safe on its own — no extra env needed. Every spawned CLI carries egress mode `off`, so
   * the flush worker is never created and nothing is POSTed. Do not reach for
   * `__SQ_CLI_TELEMETRY_FLUSH__=1`: it no-ops `commitTelemetryFacts()`, so neither
   * handler facts (`CliAnalysisCompleted`, `CliIntegrationConfigured`) nor
   * `CliCommandExecuted` are written.
   */
  withTelemetryEnabled(): this {
    this._telemetryEnabled = true;
    return this;
  }

  /** Opts out of local stats collection, equivalent to `sonar config set stats.enabled false`. */
  withStatsDisabled(): this {
    this._statsDisabled = true;
    return this;
  }

  /**
   * Installs a fake `docker` binary in the isolated test environment.
   * When called, `detectContainerRuntime()` will find it and MCP running-status
   * checks will work without a real Docker daemon.
   * `mcpRunning` controls whether `docker ps` reports the MCP container as active.
   */
  withDockerMock(mcpRunning = false, infoExitCode = 0): this {
    this._dockerMockRunning = mcpRunning;
    this._dockerMockInfoExitCode = infoExitCode;
    return this;
  }

  /**
   * Registers a declaratively tracked SQAA hook feature for a project.
   * Required for `analyze agentic` and `analyze` (full pipeline) to run Agentic Analysis.
   */
  withSqaaFeature(
    projectRoot: string,
    projectKey: string,
    orgKey?: string,
    serverUrl?: string,
    options?: { targetRoot?: string; repoRoot?: string; featureId?: string },
  ): this {
    this.sqaaFeatures.push({
      projectRoot,
      projectKey,
      orgKey,
      serverUrl,
      targetRoot: options?.targetRoot,
      repoRoot: options?.repoRoot,
      featureId: options?.featureId,
    });
    return this;
  }

  /**
   * Seeds the per-edit-hook Vortex entitlement-loss warning throttle with a
   * previous warning timestamp. A recent value suppresses the next
   * entitlement-loss warning; an old (or absent) value lets it through.
   */
  withVortexEntitlementLossWarnedAt(iso: string): this {
    this.installedFeatureSeeds.push((state) => {
      state.config.vortexEntitlementLossNotice = { lastWarnedAt: iso };
    });
    return this;
  }

  /** Carries the other-connection warning throttle into the next run, which rewrites state. */
  withOtherConnectionNotices(notices: CliState['config']['otherConnectionNotices']): this {
    this.installedFeatureSeeds.push((state) => {
      state.config.otherConnectionNotices = notices;
    });
    return this;
  }

  /**
   * Registers a declaratively tracked Context Augmentation feature for a
   * project. This mirrors the state consumed by `sonar context`.
   */
  withContextAugmentationSkill(
    projectRoot: string,
    projectKey: string,
    orgKey?: string,
    serverUrl?: string,
    scaEnabled = false,
  ): this {
    this.contextAugmentationSkills.push({
      projectRoot,
      projectKey,
      orgKey,
      serverUrl,
      scaEnabled,
    });
    return this;
  }

  /**
   * Seeds `state.knownServerProjectMappings` directly — the fast path `discoverProject`
   * (and thus SQAA/CAG project-key resolution) reads. Use this for scenarios
   * `withSqaaFeature`/`withContextAugmentationSkill`'s auto-derived entry can't express
   * (e.g. distinct targetRoots resolving via worktree precedence), independent of any
   * declarative feature. `targetRoot` and `repoRoot` are kept distinct, matching the
   * production schema — pass `repoRoot` only for scenarios exercising the worktree-wide
   * fallback signal.
   */
  withKnownServerProjectMapping(
    targetRoot: string,
    projectKey: string,
    serverUrl: string,
    orgKey?: string,
    repoRoot?: string,
  ): this {
    this.knownServerProjectMappings.push({
      targetRoot: canonicalizePath(targetRoot),
      repoRoot: repoRoot ? canonicalizePath(repoRoot) : undefined,
      projectKey,
      serverUrl,
      orgKey,
    });
    return this;
  }

  /**
   * Seeds a previously-installed integration feature in the state file so
   * availability and state probes see it as already installed.
   */
  withInstalledIntegrationFeature<TOptions>(
    integration: IntegrationDeclaration<TOptions>,
    featureId: string,
    scope: IntegrationScope = 'global',
    targetRoot = '',
  ): this {
    this.installedFeatureSeeds.push((state) => {
      const feature = integration.features.find((entry) => entry.id === featureId);
      if (!feature) {
        throw new Error(`Unknown feature ${integration.id}.${featureId}`);
      }
      recordInstalledFeature(
        state,
        {
          targetRoot,
          scope,
          executionMode: 'install',
          console: new FakeConsole(),
          resolvedDependencies: new Map(),
          attrs: {},
        },
        integration,
        feature,
        isFeatureContainer(feature) ? feature.subfeatures : [],
        { dependencies: [], resources: [], operations: [] },
      );
    });
    return this;
  }

  build(binDir?: string): CliState {
    // Default to the current CLI version so post-update is a no-op. Tests that
    // need to exercise the upgrade migration inject a stale version via
    // withCliVersion() or withRawState().
    const state = getDefaultState(this._cliVersion ?? CURRENT_CLI_VERSION);

    if (this.activeConnectionUrl) {
      const connectionId = 'test-connection-id';
      state.auth.isAuthenticated = true;
      state.auth.connections = [
        {
          id: connectionId,
          type: this.activeConnectionType,
          serverUrl: this.activeConnectionUrl,
          orgKey: this.activeConnectionOrgKey,
          tokenName: this.activeConnectionTokenName,
          userUuid: this.activeConnectionUserUuid,
          // A complete identity lets the CLI read the seeded flag decisions without enriching it first.
          ...(this._featureFlags
            ? {
                userUuid: FEATURE_FLAG_USER_UUID,
                organizationUuidV4: FEATURE_FLAG_ORGANIZATION_UUID,
                enterpriseUuid: null,
              }
            : {}),
          authenticatedAt: new Date().toISOString(),
        },
      ];
      state.auth.activeConnectionId = connectionId;
    }

    // Match production: recordInstalledDependency stores the absolute installed
    // path. binDir is omitted only by the no-arg build() callers that do not
    // care about path resolution.
    const resolvePath = (name: string): string => (binDir ? join(binDir, name) : name);

    const installedDependencies: InstalledIntegrationDependency[] = [];
    const recordDependency = (id: string, version: string, path: string): void => {
      installedDependencies.push({
        id,
        version,
        path,
        updatedAt: new Date().toISOString(),
        updatedByCliVersion: 'integration-test',
      });
    };
    if (this._installSecretsBinary) {
      recordDependency(
        SECRETS_SPEC.name,
        SECRETS_SPEC.version,
        resolvePath(buildLocalBinaryName(SECRETS_SPEC, detectPlatform())),
      );
    }
    if (this._installCagBinary) {
      recordDependency(
        CONTEXT_AUGMENTATION_BINARY_NAME,
        SONAR_CONTEXT_AUGMENTATION_VERSION,
        resolvePath(buildLocalCagBinaryName(detectPlatform())),
      );
    }
    if (this._installScaScannerBinary) {
      recordDependency(
        SCA_SCANNER_SPEC.name,
        SCA_SCANNER_SPEC.version,
        resolvePath(buildLocalBinaryName(SCA_SCANNER_SPEC, detectPlatform())),
      );
    }
    if (installedDependencies.length > 0) {
      state.dependencies = { installed: installedDependencies };
    }

    for (const feature of this.sqaaFeatures) {
      // Resolve symlinks so the stored path matches process.cwd() in the CLI subprocess
      // (e.g. /var/folders/... → /private/var/folders/... on macOS)
      const resolvedRoot = canonicalizePath(feature.projectRoot);
      recordSqaaHookFeature(state, {
        projectRoot: resolvedRoot,
        projectKey: feature.projectKey,
        orgKey: feature.orgKey ?? this.activeConnectionOrgKey,
        serverUrl: feature.serverUrl ?? this.activeConnectionUrl,
        targetRoot: feature.targetRoot,
        repoRoot: feature.repoRoot,
        featureId: feature.featureId,
      });
    }

    for (const skill of this.contextAugmentationSkills) {
      const resolvedRoot = canonicalizePath(skill.projectRoot);
      recordContextAugmentationFeature(state, {
        projectRoot: resolvedRoot,
        projectKey: skill.projectKey,
        orgKey: skill.orgKey ?? this.activeConnectionOrgKey,
        serverUrl: skill.serverUrl ?? this.activeConnectionUrl,
        scaEnabled: skill.scaEnabled ?? false,
      });
    }

    // Explicit withKnownServerProjectMapping() calls seed the persisted table directly —
    // deliberately NOT auto-derived from sqaaFeatures/contextAugmentationSkills above, since
    // in production that table is populated only by the post-update migration; leaving it
    // unpopulated here lets discoverProject's live fallback (buildKnownServerProjectMappings,
    // reading integrations.installed) do the same job the feature seeds already exercise.
    if (this.knownServerProjectMappings.length > 0) {
      state.knownServerProjectMappings = [...this.knownServerProjectMappings];
    }

    for (const seed of this.installedFeatureSeeds) {
      seed(state);
    }

    return state;
  }

  /**
   * Writes state.json, the default cli-config.properties, and the keychain JSON file, and if withSecretsBinaryInstalled() was called, copies the mock binary.
   * Leaves an existing read-only keychain in place when it already holds the
   * intended tokens, so a test can exercise delete failure.
   */
  writeTo(cliHome: string, keychainFile: string): void {
    mkdirSync(cliHome, { recursive: true });
    const stateJson =
      this._rawStateJson ?? JSON.stringify(this.build(join(cliHome, 'bin')), null, 2);
    writeFileSync(join(cliHome, 'state.json'), stateJson, 'utf-8');
    this.writeConfigFile(cliHome);
    this.writeFeatureFlagCache(cliHome);

    if (this.keychainTokens.length > 0) {
      const tokens: Record<string, string> = {};
      for (const { account, token } of this.keychainTokens) {
        tokens[account] = token;
      }
      const payload = JSON.stringify({ tokens }, null, 2);
      if (canWriteFile(keychainFile)) {
        writeFileSync(keychainFile, payload, 'utf-8');
      } else if (readFileSync(keychainFile, 'utf-8') !== payload) {
        throw new Error(`Cannot seed read-only keychain with different tokens: ${keychainFile}`);
      }
    }

    if (this._installSecretsBinary) {
      const binaryName = buildLocalBinaryName(SECRETS_SPEC, detectPlatform());
      if (this._secretsStubResponse) {
        installRecordingStub(join(cliHome, 'bin', binaryName), {
          invocationsFile: join(cliHome, SECRETS_INVOCATIONS_FILE),
          responses: { '--version': { stdout: `sonar-secrets ${SECRETS_SPEC.version}\n` } },
          fallback: this._secretsStubResponse,
        });
      } else if (this._recordSecretsInvocations) {
        const realBinaryName = `recorded-${binaryName}`;
        copyBinaryFixtureInto(cliHome, SECRETS_SPEC, realBinaryName);
        installRecordingStub(join(cliHome, 'bin', binaryName), {
          invocationsFile: join(cliHome, SECRETS_INVOCATIONS_FILE),
          delegate: join(cliHome, 'bin', realBinaryName),
        });
      } else {
        copyBinaryFixtureInto(cliHome, SECRETS_SPEC, binaryName);
      }
    }
    if (this._installScaScannerBinary) {
      const binaryName = buildLocalBinaryName(SCA_SCANNER_SPEC, detectPlatform());
      if (this._scaScannerStubManifests) {
        installRecordingStub(join(cliHome, 'bin', binaryName), {
          invocationsFile: join(cliHome, SCA_SCANNER_INVOCATIONS_FILE),
          responses: {
            'discover-manifests': {
              stdout: JSON.stringify({ files: this._scaScannerStubManifests }),
            },
          },
          fallback: { exitCode: 1 },
        });
      } else {
        copyBinaryFixtureInto(cliHome, SCA_SCANNER_SPEC, binaryName);
      }
    }

    if (this._installCagBinary) {
      this.copyCagStub(cliHome);
      this._cagSentinelPath = join(cliHome, 'cag-invocations.jsonl');
    }

    if (this._dockerMockRunning !== undefined && !IS_WINDOWS) {
      const mockBinDir = join(cliHome, 'mock-bin');
      mkdirSync(mockBinDir, { recursive: true });
      const psOutput = this._dockerMockRunning ? 'abc123' : '';
      const script = [
        '#!/bin/bash',
        'case "$1" in',
        `  info) exit ${this._dockerMockInfoExitCode} ;;`,
        `  ps) echo "${psOutput}" ;;`,
        '  *) exit 0 ;;',
        'esac',
      ].join('\n');
      writeFileSync(join(mockBinDir, 'docker'), script, { mode: EXECUTABLE_PERMS });
      this._dockerMockBinDir = mockBinDir;
    }
  }

  private writeFeatureFlagCache(cliHome: string): void {
    if (!this._featureFlags) return;
    const identity = {
      connectionType: 'cloud' as const,
      userUuid: FEATURE_FLAG_USER_UUID,
      organizationUuidV4: FEATURE_FLAG_ORGANIZATION_UUID,
      enterpriseUuid: null,
      sqsInstallationId: null,
    };
    const cache = {
      clientSideId: LAUNCHDARKLY_CLIENT_SIDE_IDS.production,
      entries: {
        [identityCacheKey(identity)]: { fetchedAt: Date.now(), flags: this._featureFlags },
      },
    };
    const dir = join(cliHome, 'launch-darkly');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'beta-flags-cache.json'), JSON.stringify(cache), 'utf-8');
  }

  /** Keys a test already wrote to cli-config.properties win over these defaults. */
  private writeConfigFile(cliHome: string): void {
    const defaults: [string, string][] = [];
    if (!this._telemetryEnabled) defaults.push(['telemetry.enabled', 'false']);
    if (this._statsDisabled) defaults.push(['stats.enabled', 'false']);

    const configFile = join(cliHome, 'cli-config.properties');
    let content = existsSync(configFile) ? readFileSync(configFile, 'utf-8') : '';
    const existing = parseProperties(content);
    const missing = defaults.filter(([key]) => !existing.has(key));
    if (missing.length === 0) return;
    for (const [key, value] of missing) {
      content = setProperty(content, key, value);
    }
    writeFileSync(configFile, content, 'utf-8');
  }

  /**
   * Copies the pre-compiled CAG stub binary (built by
   * `bun run pretest:integration`) into <cliHome>/bin under the CAG-versioned
   * filename. A real native executable rather than a shell/CMD script so
   * Windows can spawn it as a PE. Per-test parameters (sentinel path,
   * subcommand exit codes) reach the stub via env vars — see `getExtraEnv()`.
   */
  private copyCagStub(cliHome: string): void {
    const binDir = join(cliHome, 'bin');
    mkdirSync(binDir, { recursive: true });

    const versionedName = buildLocalCagBinaryName(detectPlatform());
    const destPath = join(binDir, versionedName);
    if (existsSync(destPath)) {
      return;
    }

    const stubFilename = IS_WINDOWS ? 'cag-stub.exe' : 'cag-stub';
    const source = join(import.meta.dir, '..', 'resources', stubFilename);
    if (!existsSync(source)) {
      throw new Error(
        `CAG stub binary not found at: ${source}\n` +
          `Run 'bun run pretest:integration' to compile it.`,
      );
    }
    copyFileSync(source, destPath);
    if (!IS_WINDOWS) {
      chmodSync(destPath, EXECUTABLE_PERMS);
    }
  }
}

const EXECUTABLE_PERMS = 0o755;

function canWriteFile(path: string): boolean {
  if (!existsSync(path)) {
    return true;
  }
  // accessSync(W_OK) succeeds for root regardless of mode.
  if ((statSync(path).mode & 0o222) === 0) {
    return false;
  }
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function copyBinaryFixtureInto(cliHome: string, fixture: BinarySpec, versionedName: string): void {
  const binDir = join(cliHome, 'bin');
  mkdirSync(binDir, { recursive: true });

  const source = resolveBinaryFixturePath(fixture);
  const destPath = join(binDir, versionedName);
  if (existsSync(destPath)) return;
  if (!existsSync(source)) {
    throw new Error(
      `${fixture.name} binary not found at: ${source}\n` +
        `Run 'bun run pretest:integration' to download it.`,
    );
  }
  copyFileSync(source, destPath);
  chmodSync(destPath, 0o755);
}
