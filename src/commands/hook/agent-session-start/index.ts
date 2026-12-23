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

// SessionStart/SubagentStart handler — fetches the condensed Vortex skill from
// sonar-context-augmentation and injects it as additional context at session start.
// Fails open at every step: a hook that blocks or errors on agent startup is
// worse than one that delivers no context.

import {
  startSqaaSessionSnapshot,
  type StartSqaaSessionSnapshotParams,
} from '@/commands/analyze/sqaa-analyzer-process.ts';
import { A3S_ALLOW_CHANGED_LINES_ANALYSIS_FLAG } from '@/commands/analyze/sqaa-backend.ts';
import {
  ENV_SKIP_CAG,
  isContextAugmentationSkipped,
  printSessionStartContext,
} from '@/commands/integrate/_common/context-augmentation.ts';
import { isSonarQubeCloud, type ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { authMatchesRecordedServer } from '@/core/auth/recorded-connection.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { resolveGitRepoRoot } from '@/core/host/git/worktree.ts';
import { resolveContextAugmentationBinaryPath } from '@/core/host/install/context-augmentation.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';
import logger from '@/core/observability/logger.ts';
import {
  type CompleteProjectMapping,
  isSameConnection,
} from '@/core/project-discovery/project-discovery-result.ts';
import {
  type DiscoveredProject,
  discoverProject,
  discoverProjects,
} from '@/core/project-discovery/project-info.ts';
import type { SonarConnection } from '@/core/server/connection.ts';
import { ScaClient } from '@/core/server/sca.ts';
import { noteProject } from '@/core/telemetry/project-uuid.ts';
import { AUTH_LOGIN_HINT } from '@/core/ui/components/agent-prompt-hint.ts';
import { resolveVortexEntitlement } from '@/core/vortex/entitlement.ts';

import type { HookCommandResult } from '../hook-command-result.ts';
import { readStdinJson } from '../stdin.ts';
import {
  claudeCodexAdapter,
  userVisibleClaudeCodexAdapter,
} from './agent-adapters/claude-codex-adapter.ts';
import { copilotAdapter } from './agent-adapters/copilot-adapter.ts';
import { cursorAdapter } from './agent-adapters/cursor-adapter.ts';
import { piAdapter } from './agent-adapters/pi-adapter.ts';
import { buildMultiProjectContext } from './multi-project-context.ts';
import { claimSessionWarning } from './session-warning.ts';
import type {
  SessionStartAgent,
  SessionStartAgentAdapter,
  SessionStartInput,
  SessionStartOutput,
} from './types.ts';

export async function agentSessionStart(
  ctx: CommandInvocationContext,
  agent: string,
): Promise<HookCommandResult> {
  const startedAtMs = Date.now();
  let sessionId: string | undefined;
  try {
    const adapter = resolveAdapter(agent);
    if (!adapter) {
      logSkip(`unknown agent '${agent}'`);
      return { agentSessionId: null };
    }

    let input: SessionStartInput;
    try {
      input = adapter.parse(await readStdinJson<unknown>());
    } catch {
      logSkip('unparseable stdin');
      return { agentSessionId: null };
    }
    sessionId = input.sessionId;

    const isSubagent = input.eventName === 'SubagentStart';
    const lookupStartProject = createStartProjectLookup(ctx, input);
    // A subagent reports its parent's session id, whose snapshot already exists.
    const pendingSnapshot = isSubagent
      ? undefined
      : resolveSessionSnapshot(ctx, input, startedAtMs, lookupStartProject);
    // Suppress failure warnings on SubagentStart by passing reportFailures=false.
    const output = await resolveSessionStartContext(ctx, input, !isSubagent, lookupStartProject);
    if (output !== null && (!output.userMessage || claimSessionWarning(agent, sessionId))) {
      process.stdout.write(JSON.stringify(adapter.emit(output, input)) + '\n');
    }
    // Only once the output is written, so the snapshot can neither delay nor lose it.
    await launchSessionSnapshot(await pendingSnapshot);
  } catch (err) {
    logSkip((err as Error).message);
  }
  return { agentSessionId: sessionId ?? null };
}

export async function resolveSessionStartContext(
  ctx: CommandInvocationContext,
  input: SessionStartInput,
  reportFailures = false,
  lookupStartProject = createStartProjectLookup(ctx, input),
): Promise<SessionStartOutput | null> {
  try {
    const output = await loadSessionStartContext(ctx, input, lookupStartProject);
    return output?.userMessage && !reportFailures ? null : output;
  } catch (error) {
    logSkip((error as Error).message);
    if (!reportFailures) {
      return null;
    }
    return contextWarning(
      "An unexpected error occurred. Run 'sonar auth status' and check the CLI debug logs.",
    );
  }
}

async function loadSessionStartContext(
  ctx: CommandInvocationContext,
  input: SessionStartInput,
  lookupStartProject: StartProjectLookup,
): Promise<SessionStartOutput | null> {
  if (isContextAugmentationSkipped()) {
    logSkip(`${ENV_SKIP_CAG} is set`);
    return null;
  }

  const connection = await ctx.resolveConnection();
  const startDir = input.startDir ?? process.cwd();
  const discovered = await lookupStartProject();
  const hasSonarConfig = discovered.hasSonarConfig === true;
  if (!connection) {
    return hasSonarConfig
      ? contextWarning(
          `No usable credentials. Run 'sonar auth status', then authenticate if needed. ${AUTH_LOGIN_HINT}`,
        )
      : null;
  }
  const { auth } = connection;

  if (!discovered.projectKey && !discovered.ambiguousProject) {
    if (!hasSonarConfig && !discovered.gitRemoteBindingNotFound) {
      logSkip('no project key or SonarQube configuration resolved');
      return null;
    }
    return contextWarning(
      "No project was found. Run 'sonar link <projectKey>' from the project directory.",
    );
  }
  const target = await resolveSessionStartTarget(discovered, startDir, auth, ctx);
  if (!target) {
    return null;
  }

  const [vortexEntitlement, packageCheckEnabled] = await Promise.all([
    resolveVortexEntitlement(connection),
    isPackageCheckEnabled(connection),
  ]);
  if (vortexEntitlement.status !== 'enabled') {
    logSkip(`Vortex entitlement is '${vortexEntitlement.status}'`);
    return contextWarning(
      "Vortex is unavailable for this connection. Run 'sonar auth status' and 'sonar system status'.",
    );
  }

  const binaryPath = resolveContextAugmentationBinaryPath();
  if (!binaryPath) {
    return contextWarning(
      "The context binary is not installed. Run 'sonar integrate' for your agent.",
    );
  }

  const result = await printSessionStartContext({
    binaryPath,
    scaEnabled: packageCheckEnabled,
    context: {
      workspaceDir: target.workspaceDir,
      projectKey: target.projectKey,
      serverUrl: auth.serverUrl,
      token: auth.token,
      organization: auth.orgKey,
    },
  });
  if (!result.ok) {
    logSkip(result.failureMessage ?? 'sonar-context-augmentation failed');
    return contextWarning(
      "The context command failed. Run 'sonar auth status' and 'sonar system status'.",
    );
  }
  if (result.stdout.trim().length === 0) {
    return contextWarning(
      "The context command returned no context. Run 'sonar system status' and check the CLI debug logs.",
    );
  }

  return {
    additionalContext: target.projects
      ? `${result.stdout.trimEnd()}\n\n${buildMultiProjectContext(target.repoRoot, target.projects)}`
      : result.stdout,
  };
}

/** A multi-project workspace has no `projectKey`: CAG renders the session-start context from the organization alone. */
type SessionStartTarget =
  | { workspaceDir: string; projectKey: string; projects?: undefined }
  | {
      workspaceDir: string;
      projectKey?: undefined;
      projects: CompleteProjectMapping[];
      repoRoot: string;
    };

async function resolveSessionStartTarget(
  discovered: DiscoveredProject,
  startDir: string,
  auth: ResolvedAuth,
  ctx: CommandInvocationContext,
): Promise<SessionStartTarget | null> {
  if (discovered.projectKey) {
    noteProject(auth, discovered.projectKey);
    return { workspaceDir: discovered.projectRoot, projectKey: discovered.projectKey };
  }
  // Only `.sonar-config.json` yields several projects, so listing them needs no server lookup.
  const invocationDir = canonicalizePath(startDir);
  const workspace = await discoverProjects(invocationDir, {
    auth,
    silent: true,
    console: ctx.console,
  });
  const scoped = workspace.scope(invocationDir);
  if (!isSameConnection(scoped)) {
    logSkip('projects in this workspace use different connections');
    return null;
  }
  // CAG gets the active connection below, so it must be the projects' connection too.
  const [{ serverUrl, organization }] = scoped;
  if (!authMatchesRecordedServer(auth, serverUrl) || auth.orgKey !== organization) {
    logSkip('projects in this workspace use another connection than the active one');
    return null;
  }
  return {
    workspaceDir: invocationDir,
    projects: scoped,
    repoRoot: workspace.repoRoot ?? invocationDir,
  };
}

interface SessionSnapshot {
  binaryPath: string;
  params: StartSqaaSessionSnapshotParams;
}

/** The snapshot of the session's starting files, from which Vortex later reports only the lines the session changed. */
async function resolveSessionSnapshot(
  ctx: CommandInvocationContext,
  input: SessionStartInput,
  startedAtMs: number,
  lookupStartProject: StartProjectLookup,
): Promise<SessionSnapshot | undefined> {
  try {
    const { sessionId } = input;
    if (!sessionId || isContextAugmentationSkipped()) return undefined;
    const connection = await ctx.resolveConnection();
    if (!connection || !isSonarQubeCloud(connection.auth.serverUrl)) return undefined;
    const discovered = await lookupStartProject();
    // Files outside any SonarQube project are never analyzed. The daemon that records the baseline serves one
    // project, so a workspace of several projects is not snapshotted yet.
    if (!discovered.projectKey) return undefined;
    const binaryPath = resolveContextAugmentationBinaryPath();
    if (!binaryPath || !(await ctx.isFeatureFlagEnabled(A3S_ALLOW_CHANGED_LINES_ANALYSIS_FLAG)))
      return undefined;
    const startDir = input.startDir ?? process.cwd();
    const root = (await resolveGitRepoRoot(startDir)) ?? startDir;
    const { auth } = connection;
    return {
      binaryPath,
      params: {
        sessionId,
        root,
        startedAtMs,
        context: {
          workspaceDir: discovered.projectRoot,
          projectKey: discovered.projectKey,
          serverUrl: auth.serverUrl,
          token: auth.token,
          organization: auth.orgKey,
        },
      },
    };
  } catch (err) {
    logSnapshotSkip(err);
    return undefined;
  }
}

async function launchSessionSnapshot(snapshot: SessionSnapshot | undefined): Promise<void> {
  if (!snapshot) return;
  try {
    await startSqaaSessionSnapshot(snapshot.binaryPath, snapshot.params);
  } catch (err) {
    logSnapshotSkip(err);
  }
}

function logSnapshotSkip(err: unknown): void {
  logger.debug(`Session snapshot skipped: ${(err as Error).message}`);
}

type StartProjectLookup = () => Promise<DiscoveredProject>;

/** Discovers the project at the session's start directory once, for both the context and the snapshot. */
function createStartProjectLookup(
  ctx: CommandInvocationContext,
  input: SessionStartInput,
): StartProjectLookup {
  let discovery: Promise<DiscoveredProject> | undefined;
  return () =>
    (discovery ??= ctx.resolveConnection().then((connection) =>
      discoverProject(input.startDir ?? process.cwd(), {
        auth: connection?.auth ?? null,
        silent: true,
        console: ctx.console,
      }),
    ));
}

function contextWarning(reason: string): SessionStartOutput {
  logSkip(reason);
  const userMessage = `Vortex context was not loaded. ${reason}`;
  return { userMessage, additionalContext: `Tell the user: ${userMessage}` };
}

function isPackageCheckEnabled({ auth, httpClient }: SonarConnection): Promise<boolean> {
  const client = new ScaClient(httpClient);
  return client
    .getPackageCheckEnablement(auth.connectionType, auth.orgKey)
    .map((enablement) => enablement === 'enabled')
    .orThrow();
}

function logSkip(reason: string): void {
  logger.debug(`Session start context skipped: ${reason}`);
}

const ADAPTERS: Record<SessionStartAgent, SessionStartAgentAdapter> = {
  claude: userVisibleClaudeCodexAdapter,
  codex: userVisibleClaudeCodexAdapter,
  copilot: copilotAdapter,
  cursor: cursorAdapter,
  devin: claudeCodexAdapter,
  pi: piAdapter,
};

function resolveAdapter(agent: string): SessionStartAgentAdapter | undefined {
  return ADAPTERS[agent as SessionStartAgent];
}
