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

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { parse as parseToml } from 'smol-toml';

import { isSonarQubeCloud, type ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import type { TokenCheckResult } from '@/core/auth/token.ts';
import { checkTokenStatus } from '@/core/auth/token.ts';
import { type CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { resolveFormatOption } from '@/core/commands/params.ts';
import { getBanner } from '@/core/commands/root-help.ts';
import { CLI_DIR, GLOBAL_HOOKS_DIR, LOG_DIR } from '@/core/config-constants.ts';
import { recordedFeatureResources } from '@/core/framework/features';
import { getNetworkConfig } from '@/core/host/connectivity/network-config.ts';
import type {
  CaCertConfig,
  ClientCertConfig,
  ConfigSource,
  ProxyGroup,
  ResolvedNetworkConfig,
} from '@/core/host/connectivity/types.ts';
import { CURRENT_DISTRIBUTION } from '@/core/host/distribution.ts';
import {
  runtimeHealthMessage,
  runtimeStatusLine,
} from '@/core/host/environment/runtime-health-messages.ts';
import type { ContainerRuntimeHealth } from '@/core/host/environment/tool-detector.ts';
import {
  CONTAINER_SCANNER_BINARY_NAME,
  CONTEXT_AUGMENTATION_BINARY_NAME,
  SCA_SCANNER_BINARY_NAME,
} from '@/core/host/install/install-types.ts';
import { SECRETS_SPEC } from '@/core/host/install/secrets.ts';
import {
  SCA_SCANNER_CLI_VERSION,
  SONAR_CONTAINER_SCANNER_VERSION,
  SONAR_CONTEXT_AUGMENTATION_VERSION,
} from '@/core/host/install/signatures.ts';
import { checkMcpEndpoint, type McpEndpointStatus } from '@/core/host/mcp/mcp-endpoint.ts';
import { mcpLoopbackAdvice, readMcpContainerSettings } from '@/core/host/mcp/mcp-network.ts';
import type { SonarConnection } from '@/core/server/connection.ts';
import type { CliState } from '@/core/state/state.ts';
import { loadState } from '@/core/state/state-repository.ts';
import type { Console } from '@/core/ui/console.ts';
import {
  externalUpdateGuidance,
  isStandaloneInstallerLocation,
} from '@/core/update/installation-location.ts';
import { isNewerVersion, stripBuildNumber } from '@/core/version.ts';
import {
  isVortexEntitlementLoss,
  resolveVortexEntitlement,
  type VortexEntitlementResult,
} from '@/core/vortex/entitlement.ts';

import { version as VERSION } from '../../../package.json';
import { supportedIntegrations } from '../integrate';
import { AGENT_ONBOARDING_FEATURE_ID } from '../integrate/_common/features/agent-onboarding.ts';
import { MCP_CONFIG_RESOURCE_ID } from '../integrate/_common/features/mcp-server-feature.ts';
import {
  LEGACY_SONAR_SECRETS_HOOKS_FEATURE_ID,
  SECRETS_DETECTION_FEATURE_ID,
} from '../integrate/_common/features/secrets-detection-feature.ts';
import { pendingAgentSetups } from '../integrate/_common/pending-agent-setup.ts';
import { isVortexFeature } from '../integrate/_common/vortex.ts';
import { checkAntigravitySecretsHookFile } from '../integrate/antigravity/health.ts';
import { resolveAntigravityHooksJsonPathForScope } from '../integrate/antigravity/hooks.ts';
import { checkForUpdate, type UpdateCheckResult } from '../update/update-check.ts';
import { renderCodexInstallation } from './status-codex.ts';
import {
  buildVortexJson,
  buildVortexRecommendation,
  renderVortexSection,
} from './status-vortex.ts';

const OPENCODE_CONFIG_FILE = 'opencode.json';
const SCA_SCANNER_CACHE_DIR = join(CLI_DIR, 'sca-scanner-cache');

const PROXY_SOURCE_LABELS: Record<ConfigSource, string> = {
  'sonar-env': 'SONAR_HTTPS_PROXY_URL, SONAR_HTTP_PROXY_URL, SONAR_NO_PROXY environment variables',
  'stored-config':
    'network.proxy.https, network.proxy.http, network.proxy.noProxy sonar config keys',
  'generic-env': 'HTTPS_PROXY, HTTP_PROXY, NO_PROXY environment variables',
};

const CA_CERT_SOURCE_LABELS: Record<ConfigSource, string> = {
  'sonar-env': 'SONAR_CA_CERT environment variable',
  'stored-config': 'network.tls.caCert sonar config key',
  'generic-env': 'NODE_EXTRA_CA_CERTS environment variable',
};

const CLIENT_CERT_SOURCE_LABELS: Record<ConfigSource, string> = {
  'sonar-env':
    'SONAR_TLS_CLIENT_CERT, SONAR_TLS_CLIENT_KEY_FILE, SONAR_TLS_CLIENT_PASSPHRASE environment variables',
  'stored-config':
    'network.tls.clientCert, network.tls.clientKey, network.tls.clientPassphrase sonar config keys',
  'generic-env': 'environment variables',
};

const PINNED_VERSIONS: Partial<Record<string, string>> = {
  [SECRETS_SPEC.name]: SECRETS_SPEC.version,
  [CONTEXT_AUGMENTATION_BINARY_NAME]: SONAR_CONTEXT_AUGMENTATION_VERSION,
  [SCA_SCANNER_BINARY_NAME]: SCA_SCANNER_CLI_VERSION,
  [CONTAINER_SCANNER_BINARY_NAME]: SONAR_CONTAINER_SCANNER_VERSION,
};

const BINARY_DISPLAY_NAMES: Record<string, string> = {
  [SECRETS_SPEC.name]: 'Secrets Detection',
  [CONTEXT_AUGMENTATION_BINARY_NAME]: 'Vortex Context',
  [SCA_SCANNER_BINARY_NAME]: 'Dependency Risks Scanner',
  [CONTAINER_SCANNER_BINARY_NAME]: 'Container Scanner',
};

export const VALID_FORMATS = ['text', 'json'] as const;

export interface SystemStatusOptions {
  format?: string;
  /** Deprecated CLI flag, kept working as an alias for `format: 'json'`. */
  json?: boolean;
}

type IntegrationConfigStatus = 'configured' | 'invalid' | 'not_configured';

interface McpStatus {
  config: IntegrationConfigStatus;
}

interface HooksStatus {
  config: IntegrationConfigStatus;
}

interface IntegrationInfo {
  id: string;
  name: string;
  path?: string;
  mcp?: McpStatus;
  hooks?: HooksStatus;
}

interface AuthenticatedChecks {
  tokenStatus: TokenCheckResult | null;
  vortex: VortexEntitlementResult;
}

type CliUpdateInfo = UpdateCheckResult;

function abbreviatePath(p: string): string {
  return p.replace(homedir(), '~');
}

function getBinaryDisplayName(binaryId: string): string {
  return BINARY_DISPLAY_NAMES[binaryId] ?? binaryId;
}

// integrationId → sonar integrate subcommand
const INTEGRATION_TO_COMMAND: Record<string, string> = {
  'claude-code': 'sonar integrate claude',
  'copilot-cli': 'sonar integrate copilot',
  codex: 'sonar integrate codex',
  cursor: 'sonar integrate cursor',
  antigravity: 'sonar integrate antigravity',
  opencode: 'sonar integrate opencode',
  devin: 'sonar integrate devin',
  pi: 'sonar integrate pi',
};

interface McpFeatureRecord {
  integrationId: string;
  scope: 'project' | 'global';
  targetRoot: string;
  configPath: string | undefined;
}

function findMcpFeatures(state: CliState): McpFeatureRecord[] {
  const features: McpFeatureRecord[] = [];
  for (const integration of state.integrations.installed) {
    for (const feature of integration.features) {
      if (feature.featureId === 'mcp-server') {
        features.push({
          integrationId: integration.integrationId,
          scope: feature.scope,
          targetRoot: feature.targetRoot,
          // Suffix match also accepts the pre-rename `<agent>-mcp-config` ids
          configPath: feature.resources.find((resource) =>
            resource.id.endsWith(MCP_CONFIG_RESOURCE_ID),
          )?.path,
        });
      }
    }
  }
  return features;
}

function checkOpenCodeMcpEntry(parsed: Record<string, unknown>): IntegrationConfigStatus {
  const mcp = parsed.mcp as Record<string, unknown> | undefined;
  if (!mcp || !('sonarqube' in mcp)) return 'not_configured';
  const entry = mcp.sonarqube;
  if (!entry || typeof entry !== 'object') return 'invalid';
  const { command } = entry as Record<string, unknown>;
  if (!Array.isArray(command) || command.length === 0) return 'invalid';
  return 'configured';
}

function checkMcpConfigFile(configPath: string | undefined): IntegrationConfigStatus {
  if (!configPath || !existsSync(configPath)) return 'not_configured';
  try {
    const raw = readFileSync(configPath, 'utf-8');
    if (configPath.endsWith('.toml')) {
      const parsed = parseToml(raw);
      const mcpServers = parsed.mcp_servers as Record<string, unknown> | undefined;
      if (!mcpServers || !('sonarqube' in mcpServers)) return 'not_configured';
      const entry = mcpServers.sonarqube;
      if (!entry || typeof entry !== 'object') return 'invalid';
      const { command, args } = entry as Record<string, unknown>;
      if (typeof command !== 'string' || command.length === 0 || !Array.isArray(args)) {
        return 'invalid';
      }
      return 'configured';
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (basename(configPath) === OPENCODE_CONFIG_FILE) {
      return checkOpenCodeMcpEntry(parsed);
    }
    const mcpServers = parsed.mcpServers as Record<string, unknown> | undefined;
    if (!mcpServers || !('sonarqube' in mcpServers)) return 'not_configured';
    const entry = mcpServers.sonarqube;
    if (!entry || typeof entry !== 'object') return 'invalid';
    const { command, args } = entry as Record<string, unknown>;
    if (typeof command !== 'string' || command.length === 0 || !Array.isArray(args)) {
      return 'invalid';
    }
    return 'configured';
  } catch {
    return 'invalid';
  }
}

function getMcpStatusForIntegration(
  integrationId: string,
  targetRoot: string,
  allMcpFeatures: McpFeatureRecord[],
): McpStatus | null {
  const mcpFeatures = allMcpFeatures.filter(
    (f) => f.integrationId === integrationId && f.targetRoot === targetRoot,
  );
  if (mcpFeatures.length === 0) return null;

  let hasInvalid = false;
  for (const feature of mcpFeatures) {
    const configStatus = checkMcpConfigFile(feature.configPath);
    if (configStatus === 'configured') {
      return { config: 'configured' };
    }
    if (configStatus === 'invalid') {
      hasInvalid = true;
    }
  }
  if (hasInvalid) {
    return { config: 'invalid' };
  }
  return { config: 'not_configured' };
}

function getMcpStatusMap(state: CliState): Map<string, McpStatus> {
  const allMcpFeatures = findMcpFeatures(state);

  if (allMcpFeatures.length === 0) return new Map();

  // Build a Map of unique (integrationId, targetRoot) pairs
  const uniquePairs = new Map<string, { integrationId: string; targetRoot: string }>();
  for (const f of allMcpFeatures) {
    const key = `${f.integrationId}:${f.targetRoot}`;
    if (!uniquePairs.has(key)) {
      uniquePairs.set(key, { integrationId: f.integrationId, targetRoot: f.targetRoot });
    }
  }

  const statusMap = new Map<string, McpStatus>();

  for (const [key, { integrationId, targetRoot }] of uniquePairs) {
    const status = getMcpStatusForIntegration(integrationId, targetRoot, allMcpFeatures);
    if (status) {
      statusMap.set(key, status);
    }
  }
  return statusMap;
}

function findAntigravitySecretsHookFeatures(
  state: CliState,
): Array<{ scope: 'project' | 'global'; targetRoot: string }> {
  const features: Array<{ scope: 'project' | 'global'; targetRoot: string }> = [];
  for (const integration of state.integrations.installed) {
    if (integration.integrationId !== 'antigravity') {
      continue;
    }
    for (const feature of integration.features) {
      if (
        feature.featureId === SECRETS_DETECTION_FEATURE_ID ||
        feature.featureId === LEGACY_SONAR_SECRETS_HOOKS_FEATURE_ID
      ) {
        features.push({ scope: feature.scope, targetRoot: feature.targetRoot });
      }
    }
  }
  return features;
}

function getHooksStatusMap(state: CliState): Map<string, HooksStatus> {
  const hookFeatures = findAntigravitySecretsHookFeatures(state);
  if (hookFeatures.length === 0) {
    return new Map();
  }

  const statusMap = new Map<string, HooksStatus>();
  for (const feature of hookFeatures) {
    const key = `antigravity:${feature.targetRoot}`;
    const hooksPath = resolveAntigravityHooksJsonPathForScope(feature.scope, feature.targetRoot);
    statusMap.set(key, { config: checkAntigravitySecretsHookFile(hooksPath) });
  }
  return statusMap;
}

function getInstalledIntegrations(state: CliState): IntegrationInfo[] {
  const result: IntegrationInfo[] = [];
  const mcpStatusMap = getMcpStatusMap(state);
  const hooksStatusMap = getHooksStatusMap(state);

  // The framework stores one InstalledIntegration per integrationId; multiple
  // project installs accumulate as separate features with distinct targetRoots.
  // Emit one IntegrationInfo per unique project so each installation is visible.
  for (const i of state.integrations.installed) {
    const name = supportedIntegrations.get(i.integrationId)?.displayName ?? i.integrationId;

    const configured = i.features.filter(
      (feature) => feature.featureId !== AGENT_ONBOARDING_FEATURE_ID,
    );
    const allRoots = [...new Set(configured.map((feature) => feature.targetRoot))];

    for (const root of allRoots) {
      const features = configured.filter((feature) => feature.targetRoot === root);
      result.push({
        id: i.integrationId,
        name,
        path: pathFromFeatures(features),
        mcp: mcpStatusMap.get(`${i.integrationId}:${root}`),
        hooks:
          i.integrationId === 'antigravity'
            ? hooksStatusMap.get(`${i.integrationId}:${root}`)
            : undefined,
      });
    }
  }

  // Legacy agents not already covered by declarative state.
  const declarativeIds = new Set(result.map((integration) => integration.id));
  const legacyAgents = (state as Partial<CliState>).agents;
  for (const [agentId, config] of Object.entries(legacyAgents ?? {})) {
    if (config.configured && !declarativeIds.has(agentId)) {
      const name = supportedIntegrations.get(agentId)?.displayName ?? agentId;
      // Legacy agents don't have MCP info, so leave mcp undefined
      result.push({
        id: agentId,
        name,
        path: getLegacyAgentPath(agentId, state),
        mcp: undefined,
      });
    }
  }

  return result;
}

function pathFromFeatures(
  features: CliState['integrations']['installed'][number]['features'],
): string | undefined {
  for (const feature of features) {
    for (const resource of recordedFeatureResources(feature)) {
      if (resource.path && !resource.path.endsWith('.sh') && !resource.path.endsWith('.ps1')) {
        return abbreviatePath(resource.path);
      }
    }
  }
  return undefined;
}

function getLegacyAgentPath(agentId: string, state: CliState): string | undefined {
  if (agentId === 'claude-code') {
    const ext = state.agentExtensions.find((e) => e.agentId === 'claude-code' && e.kind === 'hook');
    if (ext) {
      const base = ext.global ? homedir() : ext.projectRoot;
      return abbreviatePath(join(base, '.claude', 'settings.json'));
    }
  }
  return undefined;
}

function mcpStatusLine(mcp: McpStatus): string {
  return integrationConfigStatusLine(mcp.config);
}

function integrationConfigStatusLine(status: IntegrationConfigStatus): string {
  if (status === 'not_configured') return 'NOT CONFIGURED';
  if (status === 'invalid') return 'CONFIGURED / INVALID CONFIG';
  return 'CONFIGURED';
}

async function getCliUpdateInfo(): Promise<CliUpdateInfo | null> {
  if (!CURRENT_DISTRIBUTION.enableSelfUpdate) {
    return null;
  }

  try {
    return await checkForUpdate();
  } catch {
    return null;
  }
}

async function resolveAuthenticatedChecks(
  connection: SonarConnection | null,
): Promise<AuthenticatedChecks> {
  if (!connection) {
    return { tokenStatus: null, vortex: { status: 'not_applicable' } };
  }
  const { auth } = connection;
  const [tokenStatus, vortex] = await Promise.all([
    checkTokenStatus(auth.serverUrl, auth.token),
    resolveVortexEntitlement(connection),
  ]);
  return { tokenStatus, vortex };
}

export async function systemStatus(
  options: SystemStatusOptions,
  ctx: CommandInvocationContext,
): Promise<void> {
  const { console } = ctx;
  // `--format` carries a Commander-level default of 'text', so it is always set even
  // when only the deprecated `--json` flag was passed — `--json` flag should be checked first
  const format = resolveFormatOption(options.json ? 'json' : options.format, VALID_FORMATS, 'text');
  const state = loadState();
  const integrations = getInstalledIntegrations(state);
  const pendingIntegrations = pendingAgentSetups(state);
  const vortexInstalled = state.integrations.installed.some((integration) =>
    integration.features.some(isVortexFeature),
  );

  const connectionPromise = ctx.resolveConnection();
  const [authenticated, updateResult, endpointStatus] = await Promise.all([
    connectionPromise.then(async (connection) => ({
      connection,
      checks: await resolveAuthenticatedChecks(connection),
    })),
    getCliUpdateInfo(),
    connectionPromise.then(checkMcpEndpoint),
  ]);
  const { connection, checks } = authenticated;
  const auth = connection?.auth ?? null;
  const { tokenStatus, vortex } = checks;
  const mcp: McpEndpointStatus =
    tokenStatus?.status === 'invalid'
      ? {
          transportSelection: endpointStatus.transportSelection,
          connectionMode: null,
          serverUrl: null,
          fallbackReason: null,
          startupError: "Invalid token. Run 'sonar auth login' to reauthenticate.",
          containerRuntime: null,
        }
      : endpointStatus;
  const { containerRuntime, startupError } = mcp;

  const binaries = state.dependencies.installed
    .filter((d): d is typeof d & { path: string; version: string } => !!(d.path && d.version))
    .map((d) => {
      const pinned = PINNED_VERSIONS[d.id];
      return {
        name: d.id,
        version: d.version,
        path: abbreviatePath(d.path),
        updateAvailable: pinned !== undefined && isNewerVersion(d.version, pinned),
        latestVersion: pinned ?? d.version,
      };
    });

  const cacheDirs = [
    { id: 'logs', name: 'Logs', path: LOG_DIR },
    {
      id: 'sca-scanner-cache',
      name: 'Dependency Risks Scanner Cache',
      path: SCA_SCANNER_CACHE_DIR,
    },
    { id: 'global-git-hooks', name: 'Global Git Hooks', path: GLOBAL_HOOKS_DIR },
  ];
  const cache: CacheInfo[] = cacheDirs.map(({ id, name, path }) => ({
    id,
    name,
    path: abbreviatePath(path),
    present: existsSync(path) && statSync(path).isDirectory(),
  }));

  const mcpConfigured = integrations.some(
    (integration) => integration.mcp?.config === 'configured',
  );
  const hasMcpIssues =
    (mcpConfigured &&
      (startupError !== null ||
        (containerRuntime !== null && containerRuntime.status !== 'ready'))) ||
    integrations.some((integration) => integration.mcp?.config === 'invalid');
  const hasHooksIssues = integrations.some((i) => i.hooks?.config === 'invalid');

  const network = await getNetworkConfig();

  const hasIssues =
    tokenStatus?.status !== 'valid' ||
    hasMcpIssues ||
    hasHooksIssues ||
    network.error !== undefined ||
    isVortexEntitlementLoss(vortex, vortexInstalled);
  const recommendations = buildRecommendations(
    tokenStatus,
    updateResult,
    { integrations, containerRuntime, startupError, mcpConfigured },
    network,
    vortex,
    vortexInstalled,
    auth,
  );
  if (mcpConfigured && auth && mcp.connectionMode === 'container' && !mcp.startupError) {
    const mcpAdvice = mcpLoopbackAdvice(auth, await readMcpContainerSettings());
    if (mcpAdvice) {
      recommendations.push(`MCP container networking: ${mcpAdvice}`);
    }
  }

  const data: StatusData = {
    mcp,
    auth,
    tokenStatus,
    binaries,
    cache,
    integrations,
    pendingIntegrations,
    containerRuntime,
    network,
    vortex,
    hasIssues,
    recommendations,
  };

  if (format === 'json') {
    printJsonStatus(VERSION, data, console);
    return;
  }

  renderTextStatus(VERSION, data, console);
}

type BinaryInfo = {
  name: string;
  version: string;
  path: string;
  updateAvailable: boolean;
  latestVersion: string;
};
type CacheInfo = { id: string; name: string; path: string; present: boolean };

interface StatusData {
  mcp: McpEndpointStatus;
  auth: ResolvedAuth | null;
  tokenStatus: TokenCheckResult | null;
  binaries: BinaryInfo[];
  cache: CacheInfo[];
  integrations: IntegrationInfo[];
  pendingIntegrations: ReturnType<typeof pendingAgentSetups>;
  containerRuntime: ContainerRuntimeHealth | null;
  network: ResolvedNetworkConfig;
  vortex: VortexEntitlementResult;
  hasIssues: boolean;
  recommendations: string[];
}

function runtimeRecommendations(
  containerRuntime: ContainerRuntimeHealth | null,
  startupError: string | null,
  mcpConfigured: boolean,
  tokenStatus: TokenCheckResult | null,
): string[] {
  if (!mcpConfigured || tokenStatus === null || tokenStatus.status === 'invalid') return [];
  if (startupError) return [startupError];
  const message = runtimeHealthMessage(containerRuntime);
  return message ? [message] : [];
}

function buildRecommendations(
  tokenStatus: TokenCheckResult | null,
  updateResult: UpdateCheckResult | null,
  mcp: {
    integrations: IntegrationInfo[];
    containerRuntime: ContainerRuntimeHealth | null;
    startupError: string | null;
    mcpConfigured: boolean;
  },
  network: ResolvedNetworkConfig,
  vortexEntitlement: VortexEntitlementResult,
  vortexInstalled: boolean,
  auth: ResolvedAuth | null,
): string[] {
  const recommendations: string[] = [];
  const { integrations, containerRuntime, startupError } = mcp;
  if (tokenStatus === null) recommendations.push("Run 'sonar auth login' to authenticate");
  if (tokenStatus?.status === 'invalid')
    recommendations.push("Run 'sonar auth login' to reauthenticate");
  if (network.error !== undefined)
    recommendations.push(`Fix client certificate configuration: ${network.error}`);
  const vortexRecommendation = buildVortexRecommendation(
    vortexEntitlement,
    vortexInstalled,
    auth?.orgKey,
    auth != null && !isSonarQubeCloud(auth.serverUrl),
  );
  if (vortexRecommendation) recommendations.push(vortexRecommendation);
  if (updateResult && !updateResult.upToDate) {
    recommendations.push(
      isStandaloneInstallerLocation()
        ? `Run 'sonar update' to update to v${updateResult.latest.version.noBuild.text}`
        : `Update available: v${updateResult.latest.version.noBuild.text}. ${externalUpdateGuidance()}`,
    );
  }

  const seenMcpIntegrations = new Set<string>();
  for (const integration of integrations) {
    if (seenMcpIntegrations.has(integration.id) || integration.mcp?.config !== 'invalid') {
      continue;
    }
    seenMcpIntegrations.add(integration.id);
    const integrateCmd = INTEGRATION_TO_COMMAND[integration.id] ?? 'sonar integrate claude';
    recommendations.push(`Run '${integrateCmd}' to reinstall MCP configuration`);
  }

  recommendations.push(
    ...runtimeRecommendations(containerRuntime, startupError, mcp.mcpConfigured, tokenStatus),
  );

  const seenHooksIntegrations = new Set<string>();
  for (const integration of integrations) {
    if (seenHooksIntegrations.has(integration.id) || integration.hooks?.config !== 'invalid') {
      continue;
    }
    seenHooksIntegrations.add(integration.id);
    const integrateCmd = INTEGRATION_TO_COMMAND[integration.id] ?? 'sonar integrate antigravity';
    recommendations.push(`Run '${integrateCmd}' to reinstall secrets hook configuration`);
  }

  return recommendations;
}

function tokenStatusLabel(tokenStatus: TokenCheckResult | null): string {
  if (tokenStatus === null) return 'not_set';
  if (tokenStatus.status === 'valid') return 'active';
  if (tokenStatus.status === 'invalid') return 'invalid';
  return 'set_unverified';
}

function buildClientCertJson(network: ResolvedNetworkConfig) {
  if (network.clientCert) {
    return {
      source: CLIENT_CERT_SOURCE_LABELS[network.clientCert.source],
      certPath: network.clientCert.certPath,
      ...(network.clientCert.keyPath !== null && { keyPath: network.clientCert.keyPath }),
      passphraseSet: Boolean(network.clientCert.passphrase),
    };
  }
  if (network.error !== undefined) {
    return { error: network.error };
  }
  return null;
}

function printJsonStatus(version: string, data: StatusData, console: Console): void {
  const {
    auth,
    tokenStatus,
    binaries,
    cache,
    integrations,
    containerRuntime,
    network,
    vortex,
    hasIssues,
    recommendations,
  } = data;
  console.print(
    JSON.stringify(
      {
        version,
        auth: auth
          ? {
              status: 'authenticated',
              server: auth.serverUrl,
              ...(auth.orgKey ? { org: auth.orgKey } : {}),
              token: tokenStatusLabel(tokenStatus),
              ...(tokenStatus?.errorMessage ? { tokenError: tokenStatus.errorMessage } : {}),
            }
          : { status: 'unauthenticated', token: 'not_set' },
        binaries: binaries.map(({ name, version, path, updateAvailable, latestVersion }) => ({
          id: name,
          name: getBinaryDisplayName(name),
          version,
          path,
          updateAvailable,
          ...(updateAvailable ? { latestVersion: stripBuildNumber(latestVersion) } : {}),
        })),
        cache,
        integrations: integrations.map(({ id, name, path, mcp, hooks }) => ({
          id,
          name,
          ...(path ? { path } : {}),
          ...(mcp
            ? {
                mcp: {
                  configured: mcp.config !== 'not_configured',
                  valid: mcp.config === 'configured',
                },
              }
            : {}),
          ...(hooks
            ? {
                hooks: {
                  configured: hooks.config !== 'not_configured',
                  valid: hooks.config === 'configured',
                },
              }
            : {}),
        })),
        pendingIntegrations: data.pendingIntegrations,
        mcpRuntime: containerRuntime,
        mcp: data.mcp,
        vortex: buildVortexJson(vortex),
        network: {
          proxy: network.proxy
            ? {
                source: PROXY_SOURCE_LABELS[network.proxy.source],
                proxyHttps: network.proxy.proxyHttps?.getUrl() ?? null,
                proxyHttp: network.proxy.proxyHttp?.getUrl() ?? null,
                noProxy: network.proxy.noProxy,
              }
            : null,
          caCert: network.caCert
            ? {
                source: CA_CERT_SOURCE_LABELS[network.caCert.source],
                path: network.caCert.path,
              }
            : null,
          clientCertificate: buildClientCertJson(network),
        },
        healthy: !hasIssues,
        recommendations,
      },
      null,
      2,
    ),
  );
}

function renderTokenLine(
  tokenStatus: TokenCheckResult | null,
  serverUrl: string | undefined,
  console: Console,
): void {
  if (tokenStatus === null) {
    console.text('  • Token:   Not Set');
  } else if (tokenStatus.status === 'valid') {
    console.text('  • Token:   Active');
  } else if (tokenStatus.status === 'invalid') {
    console.text('  • Token:   Invalid');
  } else {
    const detail = tokenStatus.errorMessage ? `: ${tokenStatus.errorMessage}` : '';
    console.text(`  • Token:   Set, Unverified (${serverUrl} is unreachable${detail})`);
  }
}

function renderAuthSection(
  auth: ResolvedAuth | null,
  tokenStatus: TokenCheckResult | null,
  console: Console,
): void {
  console.text('AUTHENTICATION');
  if (auth) {
    console.text(`  • Server:  ${auth.serverUrl}`);
    if (auth.orgKey) console.text(`  • Org:     ${auth.orgKey}`);
  }
  renderTokenLine(tokenStatus, auth?.serverUrl, console);
}

function renderBinariesSection(binaries: BinaryInfo[], console: Console): void {
  if (binaries.length === 0) return;
  console.blank();
  console.text('BINARIES');
  for (const b of binaries) {
    const displayName = getBinaryDisplayName(b.name);
    console.text(`  • ${displayName}: Installed (${b.path})`);
    const versionSuffix = b.updateAvailable
      ? ` (Update available: v${stripBuildNumber(b.latestVersion)})`
      : '';
    console.text(`      Version:  v${b.version}${versionSuffix}`);
  }
}

function renderCacheSection(cache: CacheInfo[], console: Console): void {
  console.blank();
  console.text('CACHE');
  for (const c of cache) {
    const status = c.present ? c.path : 'empty';
    console.text(`  • ${c.name}: ${status}`);
  }
}

function renderIntegrationsSection(
  integrations: IntegrationInfo[],
  containerRuntime: ContainerRuntimeHealth | null,
  console: Console,
): void {
  if (integrations.length === 0) return;
  console.blank();
  console.text('INTEGRATIONS');
  for (const i of integrations) {
    if (i.id === 'codex') {
      renderCodexInstallation(i.path, console);
    } else {
      const line = i.path ? `${i.name}: CONFIGURED (${i.path})` : `${i.name}: CONFIGURED`;
      console.text(`  • ${line}`);
    }
    if (i.mcp) {
      console.text(`    • MCP Server: ${mcpStatusLine(i.mcp)}`);
    }
    if (i.hooks) {
      console.text(`    • Secrets Hook: ${integrationConfigStatusLine(i.hooks.config)}`);
    }
  }
  if (containerRuntime) console.text(`  • MCP Runtime: ${runtimeStatusLine(containerRuntime)}`);
}

export function renderMcpEndpoint(status: McpEndpointStatus, console: Console): void {
  console.blank();
  console.text('MCP (sonar run mcp)');
  if (status.startupError) {
    console.text(`  • Cannot start: ${status.startupError}`);
    return;
  }
  const source =
    status.transportSelection?.source === 'config'
      ? `, from mcp.transport=${status.transportSelection.mode}`
      : '';
  if (status.connectionMode === 'hosted') {
    console.text(`  • Transport: HTTP (hosted)${source}`);
    console.text(`  • Endpoint: ${status.serverUrl}`);
  } else if (status.connectionMode === 'container') {
    console.text(`  • Transport: stdio (local container)${source}`);
    console.text(`  • SonarQube server URL: ${status.serverUrl}`);
  }
  if (status.fallbackReason) console.text(`  • Using container because ${status.fallbackReason}.`);
  if (status.containerRuntime)
    console.text(`  • Container runtime: ${runtimeStatusLine(status.containerRuntime)}`);
}

function renderRecommendationsSection(recommendations: string[], console: Console): void {
  if (recommendations.length === 0) return;
  console.blank();
  console.text('RECOMMENDATIONS');
  for (const r of recommendations) {
    console.text(`  • ${r}`);
  }
}

function renderProxySubsection(proxy: ProxyGroup, console: Console): void {
  console.blank();
  console.text(`  Proxy (${PROXY_SOURCE_LABELS[proxy.source]}):`);
  if (proxy.proxyHttps) {
    console.text(`    • HTTPS:     ${proxy.proxyHttps.getUrl()}`);
  }
  if (proxy.proxyHttp) {
    console.text(`    • HTTP:      ${proxy.proxyHttp.getUrl()}`);
  }
  if (proxy.noProxy) {
    console.text(`    • No Proxy:  ${proxy.noProxy}`);
  }
}

function renderCaCertSubsection(caCert: CaCertConfig, console: Console): void {
  console.blank();
  console.text(`  CA Certificate (${CA_CERT_SOURCE_LABELS[caCert.source]}):`);
  console.text(`    • ${caCert.path}`);
}

function renderClientCertSubsection(
  clientCert: ClientCertConfig | null,
  error: string | undefined,
  console: Console,
): void {
  console.blank();
  if (clientCert) {
    console.text(`  Client Certificate (${CLIENT_CERT_SOURCE_LABELS[clientCert.source]}):`);
    console.text(`    • Certificate: ${clientCert.certPath}`);
    if (clientCert.keyPath !== null) {
      console.text(`    • Key:         ${clientCert.keyPath}`);
    }
    console.text(`    • Passphrase:  ${clientCert.passphrase ? 'Set' : 'Not set'}`);
  } else {
    console.text('  Client Certificate:');
    console.warn(`    ✗ ${error}`);
  }
}

function renderNetworkSection(network: ResolvedNetworkConfig, console: Console): void {
  console.blank();
  console.text('NETWORK');
  if (!network.proxy && !network.caCert && !network.clientCert && !network.error) {
    console.text('  No advanced network configuration detected.');
    return;
  }
  if (network.proxy) {
    renderProxySubsection(network.proxy, console);
  }
  if (network.caCert) {
    renderCaCertSubsection(network.caCert, console);
  }
  if (network.clientCert ?? network.error) {
    renderClientCertSubsection(network.clientCert, network.error, console);
  }
}

function renderTextStatus(version: string, data: StatusData, console: Console): void {
  const {
    auth,
    tokenStatus,
    binaries,
    cache,
    integrations,
    containerRuntime,
    network,
    vortex,
    hasIssues,
    recommendations,
  } = data;
  console.print(getBanner(version));
  console.blank();

  if (hasIssues) {
    console.warn('SYSTEM CHECK: Issues found');
  } else {
    console.success('SYSTEM CHECK: Healthy');
  }
  console.blank();

  renderAuthSection(auth, tokenStatus, console);
  renderNetworkSection(network, console);
  renderBinariesSection(binaries, console);
  renderCacheSection(cache, console);
  renderIntegrationsSection(integrations, containerRuntime, console);
  for (const pending of data.pendingIntegrations) {
    const status = pending.status === 'retry_setup' ? 'Retry setup' : 'Waiting for sign-in';
    console.print(`${pending.agent}: ${status}`);
  }
  renderMcpEndpoint(data.mcp, console);
  renderVortexSection(vortex, console);
  renderRecommendationsSection(recommendations, console);
}
