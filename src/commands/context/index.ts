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

import { spawn } from 'node:child_process';

import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { authMatchesRecordedServer } from '@/core/auth/recorded-connection.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { SONAR_CONTEXT_INVOCATION } from '@/core/config-constants.ts';
import { buildContextAugmentationEnv } from '@/core/host/context-augmentation-env.ts';
import { resolveContextAugmentationBinaryPath } from '@/core/host/install/context-augmentation.ts';
import logger from '@/core/observability/logger.ts';
import { discoverProjects } from '@/core/project-discovery/project-info.ts';
import { unresolvedProjectError } from '@/core/project-discovery/unresolved-project.ts';
import type { Console } from '@/core/ui/console.ts';

// Commander may assign --help/-h to the optional [action] positional on some platforms.
function buildForwardedArgs(
  action: string | undefined,
  args: string[],
): { forwarded: string[]; isHelp: boolean } {
  let forwarded: string[];
  if (action) {
    forwarded = [action, ...args];
  } else if (args.length > 0) {
    forwarded = args;
  } else {
    forwarded = ['--help'];
  }
  const isHelp = forwarded[0] === '--help' || forwarded[0] === '-h';
  return { forwarded, isHelp };
}

/**
 * Derive the telemetry subcommand for a `sonar context` passthrough invocation.
 * Records `help` for --help/-h, leading positional tokens up to the first flag
 * for normal actions (e.g. `tool stop` for `tool stop --all`), and null for bare
 * `sonar context`. Whitespace inside or between tokens is collapsed to a single
 * space so quoting quirks don't create separate telemetry buckets. Option values
 * are intentionally never captured.
 */
export function derivePassthroughSubcommand(
  action: string | undefined,
  args: string[],
): string | null {
  const all = action ? [action, ...args] : args;
  if (all.length === 0) return null;
  if (all[0] === '--help' || all[0] === '-h') return 'help';
  const positionals: string[] = [];
  for (const token of all) {
    if (token.startsWith('-')) break;
    for (const word of token.split(/\s+/)) {
      if (word.length > 0) positionals.push(word);
    }
  }
  return positionals.length > 0 ? positionals.join(' ') : null;
}

interface RecordedContextAugmentationConfig {
  organization?: string;
  projectKey?: string;
  serverUrl?: string;
  /** The discovered project's own directory; set only when a project actually resolved. */
  workspaceDir?: string;
}

/**
 * Resolve org/project/server via the shared project-discovery pipeline (`discoverProjects`, the
 * same one SQAA's lookup uses), scoped to `cwd`. `workspaceDir` is the project's `projectRoot`
 * directly — discovery always anchors it to the current worktree (never a different one a matched
 * mapping happens to point at), so no extra resolution is needed here. When `requiresSingleProject`
 * is set, several projects covering `cwd`, or linked projects none of which covers it, throw.
 */
async function resolveRecordedContextAugmentationConfig(
  cwd: string,
  auth: ResolvedAuth,
  console: Console,
  requiresSingleProject: boolean,
): Promise<RecordedContextAugmentationConfig> {
  const discovered = await discoverProjects(cwd, {
    auth,
    silent: true,
    console,
  });
  const scoped = discovered.scope(cwd);
  if (scoped.length === 1) {
    const [project] = scoped;
    return {
      organization: project.organization,
      projectKey: project.projectKey,
      serverUrl: project.serverUrl,
      workspaceDir: project.projectRoot,
    };
  }
  // Only `.sonar-config.json` yields several projects; without it, CAG's own "integration context missing" error already says what to do.
  if (requiresSingleProject && discovered.fromSharedConfig) {
    throw unresolvedProjectError(discovered, cwd);
  }
  return {};
}

const PROJECTLESS_FLAGS = new Set(['--help', '-h', '--version', '-V']);

/** Management (`tool`), hook (`__hook`), help and version requests run without a project, so they never fail on an ambiguous one. */
function requiresSingleProject(forwarded: string[]): boolean {
  const [action] = forwarded;
  if (forwarded.some((arg) => PROJECTLESS_FLAGS.has(arg))) {
    return false;
  }
  return action !== 'tool' && !action.startsWith('__');
}

function resolveContextToken(
  auth: ResolvedAuth,
  serverUrl: string,
  organization: string | undefined,
): string {
  if (authMatchesRecordedServer(auth, serverUrl)) {
    return auth.token;
  }

  const connection = organization ? `${serverUrl} (${organization})` : serverUrl;
  const organizationHint = organization ? ` plus SONARQUBE_CLI_ORG=${organization}` : '';
  const remediationHint = auth.comesFromEnv()
    ? `Environment credentials point at ${auth.serverUrl}. Set SONARQUBE_CLI_SERVER=${serverUrl}` +
      organizationHint +
      ' with a matching SONARQUBE_CLI_TOKEN, or unset SONARQUBE_CLI_TOKEN, SONARQUBE_CLI_SERVER, and SONARQUBE_CLI_ORG, then ' +
      `run sonar auth login --server ${serverUrl}.`
    : `Run sonar auth login --server ${serverUrl} first.`;
  throw new CommandFailedError(
    `Not authenticated for the recorded Vortex Context connection: ${connection}.`,
    { remediationHint },
  );
}

export interface RunContextPassthroughOptions {
  stdinPayload?: string;
  ctx: CommandInvocationContext;
  /** Organization UUID v4 handed to CAG so it skips the lookup. */
  organizationId?: string;
  /** Explicit project key; wins over the discovered one. */
  projectKey?: string;
}

async function resolveContextEnv(
  forwarded: string[],
  isHelp: boolean,
  ctx: CommandInvocationContext,
): Promise<NodeJS.ProcessEnv> {
  let env: NodeJS.ProcessEnv;
  if (isHelp) {
    // CAG gates commands such as `compass` on a per-organization cache keyed by URL plus organization, so help needs both but never a token.
    const auth = await options.ctx.resolveAuthOrNull({ silent: true });
    env = await buildContextAugmentationEnv(
      auth ? { organization: auth.orgKey, serverUrl: auth.serverUrl } : undefined,
    );
  } else {
    const authResult = await ctx.resolveAuth();
    if (authResult.isErr()) {
      throw authResult.error;
    }
    const auth = authResult.value;
    if (!auth) {
      throw new CommandFailedError('Not authenticated.', {
        remediationHint: 'Run: sonar auth login',
      });
    }
    const recordedConfig = await resolveRecordedContextAugmentationConfig(
      process.cwd(),
      auth,
      ctx.console,
      requiresSingleProject(forwarded),
    );
    const serverUrl = recordedConfig.serverUrl ?? auth.serverUrl;
    const organization = recordedConfig.organization ?? auth.orgKey;
    env = await buildContextAugmentationEnv({
      organization,
      organizationId: options.organizationId,
      projectKey: options.projectKey ?? recordedConfig.projectKey,
      serverUrl,
      token: resolveContextToken(auth, serverUrl, organization),
      workspaceDir: recordedConfig.workspaceDir,
    });
  }
  return env;
}

export async function runContextPassthrough(
  action: string | undefined,
  args: string[],
  options: RunContextPassthroughOptions,
): Promise<void> {
  const binaryPath = resolveContextAugmentationBinaryPath() ?? 'sonar-context-augmentation';
  const { forwarded, isHelp } = buildForwardedArgs(action, args);

  const env = await resolveContextEnv(forwarded, isHelp, options.ctx);

  const { stdinPayload } = options;

  await new Promise<void>((resolve, reject) => {
    const child = spawn(binaryPath, forwarded, {
      stdio: stdinPayload === undefined ? 'inherit' : ['pipe', 'inherit', 'inherit'],
      env,
      argv0: SONAR_CONTEXT_INVOCATION,
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        reject(
          new CommandFailedError('Vortex Context is not installed.', {
            remediationHint:
              'Run "sonar integrate claude" or "sonar integrate copilot" to install it.',
          }),
        );
      } else {
        reject(err);
      }
    });
    child.on('exit', (code) => {
      process.exitCode = code ?? 1;
      resolve();
    });

    if (stdinPayload !== undefined) {
      // Rejecting here would let the child's later exit overwrite the failure, so its exit code reports the outcome.
      child.stdin?.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EPIPE') {
          logger.warn(`Could not deliver input to Vortex Context: ${err.message}`);
        }
      });
      child.stdin?.end(stdinPayload);
    }
  });
}

/**
 * Run a hook through Vortex Context and return its stdout, for a caller that merges the
 * output with other subscribers'. A non-zero exit is not an error here, the caller reads the output.
 */
export async function runContextCapture(
  action: string,
  args: string[],
  options: Required<RunContextPassthroughOptions>,
): Promise<string> {
  const binaryPath = resolveContextAugmentationBinaryPath() ?? 'sonar-context-augmentation';
  const { forwarded } = buildForwardedArgs(action, args);
  const env = await resolveContextEnv(forwarded, false, options.ctx);

  return new Promise<string>((resolve, reject) => {
    const child = spawn(binaryPath, forwarded, {
      stdio: ['pipe', 'pipe', 'inherit'],
      env,
      argv0: SONAR_CONTEXT_INVOCATION,
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') {
        logger.warn(`Could not deliver input to Vortex Context: ${err.message}`);
      }
    });
    child.stdin.end(options.stdinPayload);
  });
}
