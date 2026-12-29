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

import { Argument, type Command, Help } from 'commander';

import type { CliRuntime } from '@/core/commands/cli-runtime.ts';
import { createCliRuntime } from '@/core/commands/cli-runtime.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { getBanner, getCustomRootHelp } from '@/core/commands/root-help.ts';
import {
  isAlphaEnabledFromEnv,
  SonarCommand,
  SonarOption,
  Stage,
} from '@/core/commands/sonar-command.ts';
import { CONFIG_KEY_NAMES, type ConfigKey } from '@/core/config/config-schema.ts';
import { resolveDevOpsToken } from '@/core/devops/token.ts';
import { GitHubClient } from '@/core/github/client.ts';
import { CURRENT_DISTRIBUTION } from '@/core/host/distribution.ts';
import { initSentry } from '@/core/observability/sentry.ts';
import { commitStatsFacts } from '@/core/stats/facts.ts';
import { commitTelemetryFacts, flushTelemetry, TELEMETRY_FLUSH_MODE_ENV } from '@/core/telemetry';
import { resolveAgentSessionId } from '@/core/telemetry/agent-session.ts';
import { buildCommandFacts } from '@/core/telemetry/command-executed.ts';
import { resolveTelemetryEgress } from '@/core/telemetry/egress.ts';
import { resolveInvocationAuthForTelemetry } from '@/core/telemetry/identity.ts';
import type { Console } from '@/core/ui/console.ts';
import { QuietConsole } from '@/core/ui/quiet-console.ts';
import { migrateAgentIntegrationsToGlobalScopeSafely } from '@/core/update/global-integrations-migration.ts';
import type { PostUpdateDependencies } from '@/core/update/post-update.ts';
import { runPostUpdateActionsSafely } from '@/core/update/post-update.ts';

import { version as VERSION } from '../../package.json';
import {
  onboardCiGithub,
  type OnboardCiGithubOptions,
  validateOnboardCiGithubOptions,
} from './admin/onboard-ci/github/index.ts';
import {
  onboardCiGitlab,
  validateOnboardCiGitlabOptions,
} from './admin/onboard-ci/gitlab/index.ts';
import type { OnboardCiGitlabInput } from './admin/onboard-ci/gitlab/types.ts';
import {
  addOnboardCiOptions,
  assertOnPremiseConnection,
  assertProvisionProjectsPermission,
} from './admin/onboard-ci/shared.ts';
import { OnboardingTelemetry } from './admin/onboard-ci/telemetry.ts';
import { allowlistSecretsAdd } from './allowlist/secrets/add.ts';
import {
  allowlistSecretsClear,
  type AllowlistSecretsClearOptions,
} from './allowlist/secrets/clear.ts';
import { allowlistSecretsRemove } from './allowlist/secrets/remove.ts';
import { allowlistSecretsShow } from './allowlist/secrets/show.ts';
import { registerArchitectureCommands } from './architecture/register.ts';
import { formatOption, projectKeyExtraHelp } from './command-options.ts';
import {
  type ConfigGetOptions,
  getConfig,
  VALID_FORMATS as CONFIG_GET_VALID_FORMATS,
} from './config/get.ts';
import {
  configListExtraHelpText,
  type ConfigListOptions,
  listConfig,
  VALID_FORMATS as CONFIG_LIST_VALID_FORMATS,
} from './config/list.ts';
import { setConfig } from './config/set.ts';
import { unsetConfig } from './config/unset.ts';
import { crash, CRASH_KINDS, type CrashKind } from './crash.ts';
import type { HookCommandResult } from './hook/hook-command-result.ts';
import { registerHookCommands } from './hook-commands.ts';
import { supportedIntegrations } from './integrate';
import { AGENT_INTEGRATION_HANDLERS } from './integrate/integration-handlers.ts';
import { registerProjectCommands } from './project-commands.ts';
import { type McpRunOptions, runMcp } from './run/mcp.ts';
import { stats, type StatsOptions } from './stats/index.ts';
import { systemReset, type SystemResetOptions } from './system/reset.ts';
import {
  systemStatus,
  type SystemStatusOptions,
  VALID_FORMATS as SYSTEM_STATUS_VALID_FORMATS,
} from './system/status.ts';
import {
  updateStatus,
  type UpdateStatusOptions,
  updateVersion,
  type UpdateVersionOptions,
  VALID_FORMATS as UPDATE_STATUS_VALID_FORMATS,
} from './update';

export interface CreateCommandTreeOptions {
  isAlphaEnabled?: boolean;
  /** Shared tree console. Construct once at the process entry and pass it in. */
  console: Console;
  /** Optional pre-built runtime (tests may seed Private Beta flag keys before resolveFlags). */
  runtime?: CliRuntime;
}

/** Registers the full command tree for the given runtime (sync). */
function buildCommandTree(runtime: CliRuntime, console: Console): SonarCommand {
  // Hook handlers write an agent-native session id when present; postAction
  // resolves (env fallback) before telemetry flush.
  let capturedAgentSessionId: string | null = null;
  const COMMAND_TREE = new SonarCommand({ runtime, console });

  const postUpdateDeps: PostUpdateDependencies = {
    supportedIntegrations,
    console,
    runtime,
    agentIntegrationHandlers: AGENT_INTEGRATION_HANDLERS,
  };

  const handleHookInvocation =
    <TArgs extends unknown[]>(
      run: (ctx: CommandInvocationContext, ...args: TArgs) => Promise<HookCommandResult>,
    ): ((ctx: CommandInvocationContext, ...args: TArgs) => Promise<void>) =>
    async (ctx, ...args) => {
      const { agentSessionId } = await run(ctx, ...args);
      if (agentSessionId != null) {
        capturedAgentSessionId = agentSessionId;
      }
    };

  COMMAND_TREE.name('sonar')
    .description('SonarQube CLI')
    .argument('[command]')
    .version(VERSION, '-v, --version', 'display version for command')
    .enablePositionalOptions()
    .configureOutput({
      outputError: (str) => {
        console.blank();
        console.error(str.trim());
      },
    })
    .configureHelp({
      formatHelp: (cmd, helper) => {
        if (!cmd.parent) {
          return getCustomRootHelp(cmd as SonarCommand, helper);
        }
        return getBanner(VERSION) + '\n' + Help.prototype.formatHelp.call(helper, cmd, helper);
      },
    })
    .anonymousAction(function (this: Command, _ctx, command?: string) {
      if (command) {
        throw new CommandFailedError(`unknown command '${command}'`, {
          remediationHint: "Run 'sonar --help' to see the list of available commands.",
        });
      }
      this.outputHelp();
    });

  registerProjectCommands(COMMAND_TREE);

  // Configure things related to the CLI
  const configure = COMMAND_TREE.command('config').description('Configure CLI settings');
  configure.rootHelp({
    category: 'cli',
  });

  configure
    .command('get')
    .description('Print a stored sonar config value')
    .addArgument(new Argument('<key>', 'Config key to read').choices(CONFIG_KEY_NAMES))
    .addOption(formatOption(CONFIG_GET_VALID_FORMATS, 'text'))
    .anonymousAction((ctx, key: ConfigKey, options: ConfigGetOptions) =>
      getConfig(key, options, ctx),
    );

  configure
    .command('list')
    .description('Print every sonar config key with its current value')
    .addOption(formatOption(CONFIG_LIST_VALID_FORMATS, 'text'))
    .option('--only-set', 'Only show keys that currently have a value')
    .addHelpText('after', configListExtraHelpText())
    .anonymousAction((ctx, options: ConfigListOptions) => listConfig(options, ctx));

  configure
    .command('set')
    .description('Store a sonar config value')
    .addArgument(new Argument('<key>', 'Config key to set').choices(CONFIG_KEY_NAMES))
    .argument('[value]', 'Value to store; omit to enter it interactively without echoing')
    .anonymousAction((ctx, key: ConfigKey, value: string | undefined) =>
      setConfig(key, value, ctx),
    );

  configure
    .command('unset')
    .description('Remove a stored sonar config value')
    .addArgument(new Argument('<key>', 'Config key to unset').choices(CONFIG_KEY_NAMES))
    .anonymousAction((ctx, key: ConfigKey) => unsetConfig(key, ctx));

  COMMAND_TREE.command('stats')
    .stage(Stage.Beta())
    .description('Show what the CLI has caught or prevented for you')
    .rootHelp({
      category: 'cli',
      summary: 'Show what the CLI caught for you',
    })
    .option('--json', 'Output as JSON for machine consumption')
    .option('--full', 'Show the full view with more detail')
    .anonymousAction((ctx, options: StatsOptions) => stats(options, ctx));

  registerArchitectureCommands(COMMAND_TREE);

  // System diagnostics and maintenance
  const system = COMMAND_TREE.command('system')
    .description('System diagnostics and maintenance commands for the SonarQube CLI installation')
    .rootHelp({
      category: 'cli',
      summary: 'Inspect or reset the CLI',
    });

  system
    .command('status')
    .description('Show overall system status: authentication, installed binaries, and integrations')
    .showUpdateNotification(
      (opts) => typeof opts.format !== 'string' || opts.format.toLowerCase() !== 'json',
    )
    .addOption(formatOption(SYSTEM_STATUS_VALID_FORMATS, 'text'))
    .anonymousAction((ctx, options: SystemStatusOptions) => systemStatus(options, ctx));

  system
    .command('reset')
    .description(
      'Reset the CLI to factory defaults: remove tokens, binaries, integrations, cached files, ' +
        'and local stats data. Pass --all to also remove CLI configuration (sonar config).',
    )
    .option(
      '--force',
      'Skip the interactive confirmation prompt (required for non-interactive use)',
    )
    .option(
      '--all',
      'Also remove CLI configuration (sonar config), including network and telemetry configuration',
    )
    .anonymousAction((ctx, options: SystemResetOptions) => systemReset(options, ctx));

  // Local allowlists for SonarQube analyzers
  const allowlist = COMMAND_TREE.command('allowlist')
    .description('Manage local allowlists for SonarQube analyzers')
    .rootHelp({
      category: 'verify',
      summary: 'Mark known-safe secrets as allowed',
    });

  const allowlistSecretsCmd = allowlist
    .command('secrets')
    .description(
      'Manage the local sonar-secrets allowlist for known-safe values (test fixtures, sample tokens)',
    );

  allowlistSecretsCmd
    .command('show')
    .description('List entries in the sonar-secrets allowlist')
    .anonymousAction((ctx) => allowlistSecretsShow(ctx));

  allowlistSecretsCmd
    .command('add')
    .description(
      'Add a secret value to the sonar-secrets allowlist (interactive; requires a real terminal, not usable by agents or scripts)',
    )
    .anonymousAction((ctx) => allowlistSecretsAdd(ctx));

  allowlistSecretsCmd
    .command('remove')
    .description('Remove an entry from the sonar-secrets allowlist by key')
    .argument('<key>', 'Unique key of the allowlist entry to remove')
    .anonymousAction((ctx, key: string) => allowlistSecretsRemove(key, ctx));

  allowlistSecretsCmd
    .command('clear')
    .description('Remove all entries from the sonar-secrets allowlist')
    .option(
      '--force',
      'Skip the interactive confirmation prompt (required for non-interactive use)',
    )
    .anonymousAction((ctx, options: AllowlistSecretsClearOptions) =>
      allowlistSecretsClear(options, ctx),
    );

  // Update the CLI to the latest version
  if (CURRENT_DISTRIBUTION.enableSelfUpdate) {
    // Retry surface for a global-integrations migration the post-update run could not finish.
    // Shared with the `self-update` alias below so both retry it the same way. Skipped for a
    // pure status check through `self-update --status` or `update status`,
    // since neither must write anything.
    const retryGlobalIntegrationsMigration = async (
      thisCommand: Command,
      actionCommand: Command,
    ): Promise<void> => {
      if (
        thisCommand.opts().postUpdate ||
        thisCommand.opts().status ||
        actionCommand.name() === 'status'
      ) {
        return;
      }
      await migrateAgentIntegrationsToGlobalScopeSafely(postUpdateDeps);
    };

    const updateCommand = COMMAND_TREE.command('update')
      .description('Update SonarQube CLI to the latest version')
      .rootHelp({
        category: 'cli',
        summary: 'Update CLI to latest version',
        label: 'update [status]',
      })
      .enablePositionalOptions()
      .rejectUnknownSubcommands()
      .option('--force', 'Install the latest version even if already up to date')
      .addOption(new SonarOption('--post-update').hideHelp())
      .anonymousAction((ctx, options: UpdateVersionOptions) => {
        // The root preAction hook already ran the migrations.
        if (options.postUpdate) return;
        return updateVersion(options, ctx);
      })
      .hook('preAction', retryGlobalIntegrationsMigration);

    updateCommand
      .command('status')
      .description('Check for a newer version without installing')
      .addOption(formatOption(UPDATE_STATUS_VALID_FORMATS, 'text'))
      .anonymousAction((ctx, options: UpdateStatusOptions) => updateStatus(options, ctx));

    // Hidden compatibility alias for `sonar update`.
    COMMAND_TREE.command('self-update', { hidden: true })
      .description('Update SonarQube CLI to the latest version')
      .stage(Stage.Deprecated({ sinceVersion: '1.4', replacement: 'sonar update' }))
      .option('--status', 'Check for a newer version without installing')
      .option('--force', 'Install the latest version even if already up to date')
      .anonymousAction((ctx, options: UpdateVersionOptions & { status?: boolean }) =>
        options.status ? updateStatus({}, ctx) : updateVersion(options, ctx),
      )
      .hook('preAction', retryGlobalIntegrationsMigration);
  }

  const runCommand = COMMAND_TREE.command('run', { hidden: true }).description(
    'Run SonarQube services',
  );

  // Hidden command for running MCP server. Connects to hosted MCP or spawns an MCP Docker container and proxies stdio for MCP transport.
  runCommand
    .command('mcp')
    .description('Run the SonarQube MCP server for an agent (always connected over stdio)')
    .addOption(
      new SonarOption(
        '--transport <transport>',
        'Choose the MCP backend: stdio (container), http (hosted), or auto. Overrides the mcp.transport configuration. When omitted, uses that configuration or auto.',
      ).choices(['stdio', 'http', 'auto']),
    )
    .option('--debug', 'Enable debug logging in the MCP server container')
    .option('--read-only', 'Start the MCP server in read-only mode')
    .option(
      '--toolsets <toolsets>',
      'Comma-separated list of toolsets to enable (e.g. issues,quality-gates,duplications,dependency-risks,coverage,vortex,portfolios)',
    )
    .option('-p, --project <project>', 'Container project key (overrides auto-discovery)')
    .addHelpText(
      `after`,
      `auto prefers hosted MCP with container fallback. stdio forces a container. http requires hosted MCP.\n--project applies only to container mode and is ignored in hosted mode. For hosted tools, supply the project key in tool call arguments.\n${projectKeyExtraHelp}\nOn Windows, SONARQUBE_CLI_MCP_WSL=auto (default) tries WSL only when no native container runtime is installed. Set always to use WSL only or never to disable WSL.`,
    )
    .anonymousAction((ctx, options: McpRunOptions) => runMcp(ctx, options));

  registerHookCommands(COMMAND_TREE, handleHookInvocation);

  const onboardCi = COMMAND_TREE.command('admin')
    .stage(Stage.Alpha)
    .description('Administrative operations for platform engineers')
    .command('onboard-ci')
    .description('Open CI configuration pull/merge requests across repositories');

  addOnboardCiOptions(onboardCi.command('gitlab'), {
    reposFileDescription:
      'Path to a file listing repositories to process, one per line, relative to --group (e.g. subgroup/my-repo); omit to process all repositories in the group',
    pullRequestTrigger: 'mr',
  })
    .description('Open CI configuration MRs across GitLab repositories')
    .requiredOption(
      '--group <group>',
      'GitLab group or subgroup path to process (all nested subgroups included)',
    )
    .option('--stage <name>', 'GitLab CI stage for the generated job (omit to use no stage)')
    .option('--allow-failure', 'Add allow_failure: true to the generated job', false)
    .option(
      '--job-template <file>',
      "Path to a YAML file defining the full CI job body (image, tags, stage, script, variables, rules); {{SONAR_PROJECT_KEY}} is substituted with each repository's SonarQube project key. Mutually exclusive with --stage, --allow-failure, --trigger-on, --scanner-property, and --sonar-token-var-name",
    )
    .authenticatedAction(async (ctx, input: OnboardCiGitlabInput) => {
      let telemetry: OnboardingTelemetry | null = null;
      if (!input.dryRun) {
        telemetry = new OnboardingTelemetry('GitLab');
        ctx.recordTelemetry(telemetry);
      }
      const options = validateOnboardCiGitlabOptions(input);
      telemetry?.setWorkflowOptions({
        template: options.jobTemplate !== undefined,
        triggerOn: options.triggerOn,
      });
      assertOnPremiseConnection(ctx.auth, 'GitLab');
      await assertProvisionProjectsPermission(ctx.connection.httpClient);
      const gitlabToken = await resolveDevOpsToken(ctx.console, 'GitLab');
      return onboardCiGitlab(ctx.connection, gitlabToken, options, ctx.console, telemetry);
    });

  addOnboardCiOptions(onboardCi.command('github'), {
    reposFileDescription:
      'Path to a file listing repositories to process, one name or owner/repo per line; omit to process all repositories in the organization',
    pullRequestTrigger: 'pr',
  })
    .description('Open CI configuration PRs across GitHub.com repositories')
    .requiredOption('--org <org>', 'GitHub organization to process')
    .option(
      '--workflow-template <file>',
      'Complete workflow YAML with {{SONAR_PROJECT_KEY}} placeholders; cannot be combined with --trigger-on, --scanner-property or --sonar-token-var-name',
    )
    .authenticatedAction(async (ctx, options: OnboardCiGithubOptions) => {
      let telemetry: OnboardingTelemetry | null = null;
      if (!options.dryRun) {
        telemetry = new OnboardingTelemetry('GitHub');
        ctx.recordTelemetry(telemetry);
      }
      const workflowTemplate = validateOnboardCiGithubOptions(options);
      telemetry?.setWorkflowOptions({
        template: options.workflowTemplate !== undefined,
        triggerOn: options.triggerOn,
      });
      assertOnPremiseConnection(ctx.auth, 'GitHub');
      await assertProvisionProjectsPermission(ctx.connection.httpClient);
      const token = await resolveDevOpsToken(ctx.console, 'GitHub');
      const github = new GitHubClient(token, {
        onWarning: (message) => {
          ctx.console.warn(message);
        },
      });
      return onboardCiGithub(
        ctx.connection,
        github,
        options,
        ctx.console,
        workflowTemplate,
        telemetry,
      );
    });

  // Hidden flush command — only registered when running as a telemetry worker.
  if (process.env[TELEMETRY_FLUSH_MODE_ENV]) {
    COMMAND_TREE.command('flush-telemetry', { hidden: true }).anonymousAction((_ctx) =>
      flushTelemetry(),
    );
  }

  // Hidden crash command — only registered when tests use a local fake server.
  if (resolveTelemetryEgress().kind === 'loopback') {
    COMMAND_TREE.command('crash', { hidden: true })
      .addArgument(new Argument('<kind>').choices(CRASH_KINDS))
      .anonymousAction((ctx, kind: CrashKind) => crash(ctx, kind));
  }

  COMMAND_TREE.hook('preAction', async (_thisCommand, actionCommand) => {
    const command = actionCommand as SonarCommand;
    const quiet =
      command.commandAndSubcommand().command === 'hook' ||
      command.opts().json === true ||
      command.options.some((option) => option.long === '--format');
    // Safely: a throw from a Commander hook would abort the user's command.
    // Before Sentry init, which reads the telemetry opt-out this migrates.
    await runPostUpdateActionsSafely(
      quiet ? { ...postUpdateDeps, console: new QuietConsole() } : postUpdateDeps,
    );
  });

  // Defer Sentry initialization until a command action is about to run, so that
  // --help and --version don't pay for it (unknown commands do reach the root
  // action). The guard avoids re-initializing on nested commands.
  let sentryInitialized = false;
  COMMAND_TREE.hook('preAction', () => {
    if (sentryInitialized) return;
    sentryInitialized = true;
    initSentry();
  });

  COMMAND_TREE.hook('postAction', async (_thisCommand, actionCommand) => {
    const command = actionCommand as SonarCommand;
    if (command.opts().postUpdate) return;
    commitStatsFacts(command.invocationContext?.statsFacts() ?? []);
    const handlerFacts = command.invocationContext?.telemetryFacts() ?? [];
    await commitTelemetryFacts([...handlerFacts, ...(await buildCommandFacts(command))], {
      agentSessionId: resolveAgentSessionId(
        command.invocationContext?.currentAgentSessionId() ?? capturedAgentSessionId,
      ),
      auth: await resolveInvocationAuthForTelemetry(command.invocationContext),
      command: command.commandAndSubcommand().command,
    });
    await COMMAND_TREE.updateNotifier.maybeNotify(actionCommand);
  });

  return COMMAND_TREE;
}

/**
 * Build the CLI command tree for this invocation.
 *
 * Does not resolve auth or LaunchDarkly flags. Call
 * `runtime.flagsResolver.resolveFlags()` before `parseAsync` when Private Beta
 * visibility must match entitlement.
 */
export function createCommandTree(options: CreateCommandTreeOptions): SonarCommand {
  const { console } = options;
  const runtime =
    options.runtime ??
    createCliRuntime({
      isAlphaEnabled: options.isAlphaEnabled ?? isAlphaEnabledFromEnv(),
      console,
    });

  return buildCommandTree(runtime, console);
}
