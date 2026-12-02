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

import { Argument, type Command, Help, InvalidArgumentError } from 'commander';

import type { CliRuntime } from '@/core/commands/cli-runtime.ts';
import { createCliRuntime } from '@/core/commands/cli-runtime.ts';
import { CommandFailedError, InvalidOptionError } from '@/core/commands/command-error.ts';
import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { parseInteger } from '@/core/commands/params.ts';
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
import { GENERIC_HTTP_METHODS } from '@/core/server/http-client.ts';
import { MAX_PAGE_SIZE } from '@/core/server/projects.ts';
import { commitStatsFacts } from '@/core/stats/facts.ts';
import { commitTelemetryFacts, flushTelemetry, TELEMETRY_FLUSH_MODE_ENV } from '@/core/telemetry';
import { resolveAgentSessionId } from '@/core/telemetry/agent-session.ts';
import { buildCommandFacts } from '@/core/telemetry/command-executed.ts';
import { resolveInvocationAuthForTelemetry } from '@/core/telemetry/identity.ts';
import type { Console } from '@/core/ui/console.ts';
import { migrateAgentIntegrationsToGlobalScopeSafely } from '@/core/update/global-integrations-migration.ts';
import type { UpdateNotificationCondition } from '@/core/update/notification.ts';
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
import { analyzeAll, type AnalyzeAllOptions } from './analyze/analyze-all.ts';
import {
  analyzeContainer,
  type AnalyzeContainerOptions,
  CONTAINER_SCAN_FORMATS,
} from './analyze/container.ts';
import {
  CONTAINER_SCAN_ENGINES,
  CONTAINER_SCAN_SEVERITIES,
  type ContainerScanSeverity,
  DEFAULT_CONTAINER_FAIL_ON,
  DEFAULT_CONTAINER_TIMEOUT_SECS,
} from './analyze/container-scanner-runner.ts';
import type { Severity } from './analyze/dependency-risk-helpers/sca-scanner.ts';
import { SEVERITIES } from './analyze/dependency-risk-helpers/view-model/build/severity.ts';
import {
  analyzeDependencyRisks,
  type AnalyzeDependencyRisksOptions,
  VALID_FORMATS as DEPENDENCY_RISKS_FORMATS,
} from './analyze/dependency-risks.ts';
import { analyzeSecrets, type AnalyzeSecretsOptions } from './analyze/secrets.ts';
import { collectExcludeOption } from './analyze/secrets-scan-args.ts';
import {
  analyzeSqaa,
  type AnalyzeSqaaOptions,
  type AnalyzeSqaaRunOptions,
  VALID_FORMATS as SQAA_FORMATS,
} from './analyze/sqaa.ts';
import {
  SQAA_ANALYZE_AGENTIC_CALLER_COMMAND,
  SQAA_VERIFY_CALLER_COMMAND,
} from './analyze/sqaa-analysis-telemetry.ts';
import { SQAA_DEPTH_CHOICES } from './analyze/sqaa-depth.ts';
import { collectSqaaFileOption } from './analyze/sqaa-file-arg.ts';
import { apiCommand, type ApiCommandOptions, apiExtraHelpText } from './api/api.ts';
import { registerArchitectureCommands } from './architecture/register.ts';
import type { AuthLoginOptions } from './auth/login.ts';
import { loginAndResumeOnboarding } from './auth/login-onboarding.ts';
import { authLogout, type AuthLogoutOptions } from './auth/logout.ts';
import { authOrg } from './auth/org.ts';
import {
  authStatus,
  type AuthStatusOptions,
  VALID_FORMATS as AUTH_STATUS_VALID_FORMATS,
} from './auth/status.ts';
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
import { derivePassthroughSubcommand, runContextPassthrough } from './context';
import { AGENT_ONBOARDING_HOOK, agentOnboarding } from './hook/agent-onboarding.ts';
import { agentPostToolUse } from './hook/agent-post-tool-use.ts';
import { agentPromptSubmit } from './hook/agent-prompt-submit.ts';
import { agentSecretsMasking } from './hook/agent-secrets-masking/index.ts';
import { agentSessionStart } from './hook/agent-session-start';
import { agentStop } from './hook/agent-stop/index.ts';
import { antigravityPreToolUse } from './hook/antigravity-pre-tool-use.ts';
import { claudePostToolUseFailure } from './hook/claude-post-tool-use-failure.ts';
import { claudePreToolUse } from './hook/claude-pre-tool-use.ts';
import { codexPostToolUse } from './hook/codex-post-tool-use.ts';
import { codexPromptSubmit } from './hook/codex-prompt-submit.ts';
import { copilotPreToolUse } from './hook/copilot-pre-tool-use.ts';
import { cursorPreFileRead } from './hook/cursor-pre-file-read.ts';
import { cursorPreToolUse } from './hook/cursor-pre-tool-use.ts';
import { cursorPromptSubmit } from './hook/cursor-prompt-submit.ts';
import { devinPostToolUse } from './hook/devin-post-tool-use.ts';
import { devinPreToolUse } from './hook/devin-pre-tool-use.ts';
import { devinPromptSubmit } from './hook/devin-prompt-submit.ts';
import { devinSubagentStart } from './hook/devin-subagent-start.ts';
import { gitPreCommit, type GitPreCommitOptions } from './hook/git-pre-commit.ts';
import type { GitPrePushOptions } from './hook/git-pre-push.ts';
import { gitPrePush } from './hook/git-pre-push.ts';
import type { HookCommandResult } from './hook/hook-command-result.ts';
import { opencodeChatMessage } from './hook/opencode-chat-message.ts';
import { opencodePostToolUse } from './hook/opencode-post-tool-use.ts';
import { opencodePreToolUse } from './hook/opencode-pre-tool-use.ts';
import { piChatMessage } from './hook/pi-chat-message.ts';
import { piPostToolUse } from './hook/pi-post-tool-use.ts';
import { piPreToolUse } from './hook/pi-pre-tool-use.ts';
import { importHandler, type ImportOptions } from './import';
import { collectProjectKeyOption } from './import/monorepo-projects.ts';
import { collectRepoOption } from './import/repo-option.ts';
import { init, type InitOptions } from './init';
import { collectRoot } from './init/options.ts';
import { supportedIntegrations } from './integrate';
import type { IntegrateAgentOptions } from './integrate/_common/types.ts';
import { integrateAntigravity } from './integrate/antigravity';
import { integrateClaude } from './integrate/claude';
import { integrateCodex } from './integrate/codex';
import { integrateCopilot } from './integrate/copilot';
import { integrateCursor } from './integrate/cursor';
import { integrateDevin } from './integrate/devin';
import { integrateGit, type IntegrateGitOptions } from './integrate/git';
import { dispatchIntegration, type IntegrateBareOptions } from './integrate/integrate-bare.ts';
import { AGENT_INTEGRATION_HANDLERS } from './integrate/integration-handlers.ts';
import { integrateOpenCode } from './integrate/opencode';
import { integratePi } from './integrate/pi';
import {
  DEFAULT_LINK_LIST_PAGE_SIZE,
  link,
  type LinkListOptions,
  type LinkOptions,
  listLinks,
  MAX_LINK_LIST_PAGE_SIZE,
} from './link';
import {
  DEFAULT_STATUSES,
  listIssues,
  type ListIssuesOptions,
  VALID_FORMATS,
  VALID_MQR_SEVERITIES,
  VALID_STANDARD_SEVERITIES,
  VALID_STATUSES,
} from './list/issues.ts';
import {
  listOrganizations,
  type ListOrgOptions,
  VALID_FORMATS as ORG_VALID_FORMATS,
} from './list/org.ts';
import {
  listProjects,
  type ListProjectsOptions,
  VALID_FORMATS as PROJECTS_VALID_FORMATS,
} from './list/projects.ts';
import {
  DEFAULT_TOP as QUALITY_GATE_DEFAULT_TOP,
  qualityGateStatus,
  type QualityGateStatusOptions,
  VALID_FORMATS as QUALITY_GATE_VALID_FORMATS,
} from './quality-gate/status';
import { remediate, type RemediateOptions } from './remediate';
import { type McpRunOptions, runMcp } from './run/mcp.ts';
import { stats, STATS_SINCE_CHOICES, type StatsOptions } from './stats/index.ts';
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

const DEFAULT_PAGE_SIZE = MAX_PAGE_SIZE;

/**
 * Condition for commands with a `--format` option: only notify for `table`,
 * since JSON (and other machine-readable formats) stdout must stay pure.
 */
const isTableFormatOption: UpdateNotificationCondition = (opts) => {
  const format = typeof opts.format === 'string' ? opts.format : 'json';
  return format.toLowerCase() === 'table';
};

/** Declares the `--format <format>` option shared by every data-returning command. */
function formatOption(choices: readonly string[], defaultValue: string): SonarOption {
  return new SonarOption('--format <format>', 'Output format')
    .choices(choices)
    .default(defaultValue);
}

const projectKeyExtraHelp = `
Instead of providing an explicit --project, run 'sonar link <projectKey>' to link one to this repository.
`;

const dependencyRisksExtraHelp = `
Dependency manifest files (e.g. package-lock.json, pom.xml) will be uploaded to SonarQube for analysis.
Learn more: https://docs.sonarsource.com/sonarqube-server/advanced-security/analyzing-projects-for-dependencies#supported-languages-and-package-managers
${projectKeyExtraHelp}`;

const linkExtraHelp = `
'sonar link <projectKey>' replaces the existing links with this one.
Without a project key or --path, in an interactive terminal, 'sonar link' first asks whether to
link the repository root (the default) or choose another folder. Linking the root alone replaces
a single existing link. Choosing another, or passing --monorepo, or having several links already,
opens a tree of the repository root and folders at any depth (Tab ticks one; typing searches
folder names). Each ticked folder then gets a project, either one verified on the server or one
found by search, and is added to the existing links. Scripts and CI must pass the key.
'sonar link list --path <path>' lists the projects at, under or enclosing a file or directory.

For a monorepo, use --monorepo to add directories to the existing links:
  sonar link --monorepo api_project --path services/api
  sonar link --monorepo web_project --path services/web

Paths are relative to the repository root (the current directory outside Git).
A single link is saved as project in .sonar-config.json, several as the projects array.
Linking the same directory again updates its mapping.
`;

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

  // Manage authentication tokens and credentials
  const auth = COMMAND_TREE.command('auth')
    .description('Manage authentication tokens and credentials')
    .rootHelp({
      category: 'setup',
      summary: 'Manage authentication',
    })
    .showUpdateNotification();

  auth
    .command('login')
    .description(
      'Authenticate via browser or an existing token and save credentials in the system keychain. ' +
        'For CI and automation, use environment variables instead: https://docs.sonarsource.com/sonarqube-cli/using-sonarqube-cli/environment-variables',
    )
    .option(
      '-s, --server <server>',
      'SonarQube Server URL, SonarQube Cloud EU (https://sonarcloud.io), SonarQube Cloud US (https://sonarqube.us), or SonarQube Cloud AU (https://sonarqube.au). Defaults to SonarQube Cloud EU.',
    )
    .option('-o, --org <org>', 'SonarQube Cloud organization key (required for SonarQube Cloud)')
    .option('--with-token', 'Read an existing token from standard input')
    .option('--no-agent-setup', 'Sign in without offering or resuming coding agent setup')
    .addOption(
      new SonarOption('--format <format>', 'Output format (JSON requires --with-token)').choices([
        'text',
        'json',
      ]),
    )
    .anonymousAction((ctx, options: AuthLoginOptions) => loginAndResumeOnboarding(options, ctx));

  auth
    .command('org')
    .description('Switch the active SonarQube Cloud organization without logging in again')
    .argument('[org]', 'SonarQube Cloud organization key')
    .authenticatedAction((ctx, org: string | undefined) => authOrg(org, ctx));

  auth
    .command('logout')
    .description(
      'Remove the active connection, or all saved connections for a hostname with --server',
    )
    .option(
      '-s, --server <server>',
      'Select a saved server URL and clear all saved connections and the shared token for its hostname',
    )
    .anonymousAction((ctx, options: AuthLogoutOptions) => authLogout(ctx, options));

  auth
    .command('status')
    .description('Show active authentication connection with token verification')
    .addOption(formatOption(AUTH_STATUS_VALID_FORMATS, 'text'))
    .anonymousAction((ctx, options: AuthStatusOptions) => authStatus(options, ctx));

  // List Sonar resources
  const list = COMMAND_TREE.command('list')
    .description('List issues, projects and organizations from SonarQube Cloud or Server')
    .rootHelp({
      category: 'verify',
      summary: 'Find issues, projects and orgs',
    });

  const pageOption = new SonarOption('--page <page>', 'Page number')
    .default(1)
    .argParser(parseInteger);
  const pageSizeOption = new SonarOption('--page-size <page-size>', 'Page size (1-500)')
    .default(DEFAULT_PAGE_SIZE)
    .argParser(parseInteger);
  const listIssuesFormatOption = formatOption(VALID_FORMATS, 'json');
  list
    .command('issues')
    .description('Search for issues in SonarQube')
    .showUpdateNotification(isTableFormatOption)
    .option('-p, --project <project>', 'Project key')
    .option(
      '--statuses <statuses>',
      `Filter by status (comma-separated list of: ${VALID_STATUSES.join(', ')}). Defaults to ${DEFAULT_STATUSES.join(', ')}.`,
    )
    .option(
      '--severities <severities>',
      `Filter by severity. Valid values depend on server mode — Multi-Quality Rule (MQR) mode: ${VALID_MQR_SEVERITIES.join(', ')}; Standard Experience mode: ${VALID_STANDARD_SEVERITIES.join(', ')}.`,
    )
    .addOption(listIssuesFormatOption)
    .option('--branch <branch>', 'Branch name. Cannot be combined with --pull-request.')
    .option('--pull-request <pull-request>', 'Pull request ID. Cannot be combined with --branch.')
    .option(
      '--file <path>',
      "Limit results to one file, or to a directory's own files (not its subdirectories): a full path from the project root, or just a name if it matches only one",
    )
    .option('--new-code', 'Only show issues on new code (the leak period)')
    .addOption(pageSizeOption)
    .addOption(pageOption)
    .authenticatedAction((ctx, options: ListIssuesOptions) => listIssues(options, ctx));

  const listProjectsFormatOption = formatOption(PROJECTS_VALID_FORMATS, 'json');
  list
    .command('projects')
    .description('Search for projects in SonarQube')
    .showUpdateNotification(isTableFormatOption)
    .option('-q, --query <query>', 'Search query to filter projects by name or key')
    .addOption(listProjectsFormatOption)
    .addOption(pageOption)
    .addOption(pageSizeOption)
    .authenticatedAction((ctx, options: ListProjectsOptions) => listProjects(options, ctx));

  const listOrgFormatOption = formatOption(ORG_VALID_FORMATS, 'table');
  list
    .command('orgs')
    .alias('org')
    .description('List organizations you have access to (SonarQube Cloud only)')
    .showUpdateNotification(isTableFormatOption)
    .addOption(listOrgFormatOption)
    .addOption(pageOption)
    .addOption(pageSizeOption)
    .authenticatedAction((ctx, options: ListOrgOptions) => listOrganizations(options, ctx));

  const qualityGate = COMMAND_TREE.command('quality-gate')
    .alias('qg')
    .description('Fetch quality gate status from SonarQube Cloud or Server')
    .rootHelp({
      category: 'verify',
      summary: "Check a project's quality gate",
      label: 'quality-gate|qg',
    });

  qualityGate
    .command('status')
    .description('Show the quality gate verdict for a project')
    .argument(
      '[file]',
      'File or directory path to show conditions for, instead of the whole project',
    )
    .showUpdateNotification(isTableFormatOption)
    .option('-p, --project <project>', 'Project key')
    .addOption(formatOption(QUALITY_GATE_VALID_FORMATS, 'table'))
    .option('--branch <branch>', 'Branch name. Cannot be combined with --pull-request.')
    .option('--pull-request <pull-request>', 'Pull request ID. Cannot be combined with --branch.')
    .option('--all', 'Also show passing conditions. By default only failing conditions are shown.')
    .addOption(
      new SonarOption(
        '--category <category>',
        'Only show the breakdown for one category of failing conditions',
      ),
    )
    .addOption(
      new SonarOption('--top <top>', 'Number of entries to include in the breakdown, per condition')
        .default(QUALITY_GATE_DEFAULT_TOP)
        .argParser(parseInteger),
    )
    .authenticatedAction((ctx, file: string | undefined, options: QualityGateStatusOptions) =>
      qualityGateStatus({ ...options, file }, ctx),
    );

  COMMAND_TREE.command('import')
    .description('Import repositories from a connected DevOps platform into SonarQube')
    .rootHelp({
      category: 'setup',
      summary: 'Import repos from your DevOps platform',
    })
    .stage(Stage.Beta())
    .option(
      '--repo <slug>',
      'DevOps platform repository slug (e.g. my-org/my-repo). Repeatable and/or comma-separated to import multiple repositories. Cannot be combined with --all or --regex.',
      collectRepoOption,
      [],
    )
    .option(
      '--all',
      'Import every eligible repository in the organization (not already imported, and allowed by its project visibility settings). Cannot be combined with --repo or --regex.',
    )
    .option(
      '--regex <regex>',
      'Import only eligible repositories whose DevOps platform name (not slug) matches this regular expression.\n' +
        '\n' +
        '                   Case-sensitive by default; wrap as /pattern/flags to add flags like case-insensitive matching. Cannot be combined with --repo or --all.\n' +
        '                   Examples:\n' +
        '                       --regex "^test-"\n' +
        '                       --regex "/^archived-/i"\n',
    )
    .option(
      '--dop-setting <key>',
      'SonarQube Server only: key of the DevOps platform setting to import from. Required when several are configured and prompts are off.',
    )
    .option(
      '--monorepo <slug>',
      'Bind several projects to this one repository (e.g. my-org/my-repo) instead of creating a single project. Requires --project and/or --projects-file. Cannot be combined with --repo, --all or --regex.',
    )
    .option(
      '--project <key[=name]>',
      'With --monorepo: the key of a project to create, optionally followed by =<display name> (defaults to the key). Repeatable and comma-separated (e.g. api=API,web=Web).',
      collectProjectKeyOption,
      [],
    )
    .option(
      '--projects-file <file>',
      'With --monorepo: path to a JSON file listing the projects to create. Can be combined with --project.\n' +
        '\n' +
        '                   A JSON array of objects with a "projectKey" and an optional "projectName" (defaults to the key), the same format as the web UI import. Keys must be unique across the whole organization or server; a key that is already taken fails that project.\n' +
        '                   Example:\n' +
        '                       [\n' +
        '                         { "projectKey": "myorg_mymonorepo_api", "projectName": "API" },\n' +
        '                         { "projectKey": "myorg_mymonorepo_web", "projectName": "Web app" }\n' +
        '                       ]\n',
    )
    .option('--non-interactive', 'Skip all prompts; require explicit flags')
    .authenticatedAction((ctx, options: ImportOptions) => importHandler(options, ctx));

  COMMAND_TREE.command('api')
    .rootHelp({
      category: 'verify',
      summary: 'Call the SonarQube API',
      label: 'api <method> <endpoint>',
    })
    .argument(
      '<method>',
      `HTTP method (${GENERIC_HTTP_METHODS.map((m) => m.toLowerCase()).join(', ')})`,
    )
    .argument(
      '<endpoint>',
      'API endpoint path. Must start with "/", and can contain query parameters.',
    )
    .option(
      '-d, --data <data>',
      'JSON string for request body. The tool will automatically format as either form data or JSON body.',
    )
    .option('-v, --verbose', 'Print request and response details for debugging.')
    .description('Make authenticated API requests to SonarQube')
    .addHelpText('after', apiExtraHelpText())
    .authenticatedAction((ctx, method: string, endpoint: string, options: ApiCommandOptions) =>
      apiCommand(ctx, method, endpoint, options),
    );

  // Setup SonarQube integration for AI coding agent
  const integrateCommand = COMMAND_TREE.command('integrate')
    .description('Setup SonarQube integration for AI coding agents, git and others')
    .rootHelp({
      category: 'setup',
      summary: 'Set up SonarQube with AI coding agents or Git',
      label: 'integrate [target]',
      targets: true,
    })
    .showUpdateNotification((opts) => !opts.nonInteractive && !opts.resume)
    .option('--all', 'Set up all detected coding agents')
    .option('--resume', 'Finish prepared agent setup for the saved login without prompting')
    .option('--dismiss-agent <agent>', 'Skip SonarQube onboarding for this coding agent')
    .option('--server <url>', 'Company SonarQube server for bulk setup')
    .option('--org <key>', 'SonarQube Cloud organization for bulk setup')
    .option(
      '--non-interactive',
      'Non-interactive mode (no prompts); requires --all or an explicit agent',
    )
    .enablePositionalOptions()
    .rejectUnknownSubcommands()
    // `--non-interactive` before the agent name (e.g. `integrate --non-interactive claude`) is
    // parsed onto this command, not the subcommand it dispatches to; forward it explicitly so
    // placement doesn't silently fall back to interactive mode.
    .hook('preSubcommand', (thisCommand, subCommand) => {
      if (thisCommand.opts().resume) {
        throw new InvalidOptionError('--resume cannot be combined with an explicit tool.');
      }
      if (
        thisCommand.opts().all ||
        thisCommand.opts().server ||
        thisCommand.opts().org ||
        thisCommand.opts().dismissAgent
      ) {
        throw new InvalidOptionError(
          'Bulk setup options cannot be combined with an explicit tool.',
        );
      }
      if (thisCommand.opts().nonInteractive) {
        subCommand.setOptionValueWithSource('nonInteractive', true, 'cli');
      }
    })
    .anonymousAction((ctx, options: IntegrateBareOptions) => dispatchIntegration(ctx, options));

  integrateCommand
    .command('git')
    .description(
      'Install a Git pre-commit hook that scans staged files for secrets and dependency risks before each commit, or a Git pre-push hook that scans committed files for secrets before each push.',
    )
    .option(
      '--hook <type>',
      'Hook to install: pre-commit (scan staged files) or pre-push (scan files in unpushed commits)',
    )
    .option('--force', 'Overwrite existing hook if it is not from sonar integrate git')
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .option(
      '--local',
      'Install the hook for this repository only, instead of globally (workaround for setups where a global hook does not fit, e.g. Husky)',
    )
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; the hook is installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate git' })),
    )
    .authenticatedAction((ctx, options: IntegrateGitOptions) => integrateGit(options, ctx));

  integrateCommand
    .command('claude')
    .description(
      'Setup SonarQube integration for Claude Code. This will install secrets scanning hooks, configure Vortex analysis and MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate claude' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateClaude(options, ctx));

  integrateCommand
    .command('copilot')
    .description(
      'Setup SonarQube integration for GitHub Copilot CLI. This will install secrets scanning hooks, configure Vortex analysis and MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate copilot' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateCopilot(options, ctx));

  // `sonar context` — passthrough wrapper for sonar-context-augmentation.
  // Forwards arguments verbatim to the locally-installed CAG binary; install via
  // `sonar integrate claude` or `sonar integrate copilot`.
  COMMAND_TREE.command('context')
    .description('Augment AI agents with context from your codebase')
    .rootHelp({
      category: 'guide',
      summary: 'Give agents codebase context',
      requiresVortex: true,
      label: 'context [action] [args...]',
    })
    .argument('[action]', 'Action forwarded to sonar-context-augmentation')
    .argument('[args...]', 'Additional arguments forwarded to sonar-context-augmentation')
    .helpOption(false)
    .passThroughOptions()
    .allowUnknownOption()
    .anonymousAction(function (
      this: SonarCommand,
      _ctx,
      action: string | undefined,
      args: string[],
    ) {
      this.setPassthroughSubcommand(derivePassthroughSubcommand(action, args));
      return runContextPassthrough(action, args, { ctx: _ctx });
    });

  integrateCommand
    .command('codex')
    .description(
      'Setup SonarQube integration for Codex. This will install secrets scanning hooks, configure Vortex analysis and MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate codex' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateCodex(options, ctx));

  integrateCommand
    .command('antigravity')
    .description(
      'Setup SonarQube integration for Antigravity. Installs secrets scanning hooks, prompt-secrets instructions, and Vortex Context.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(
        Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate antigravity' }),
      ),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) =>
      integrateAntigravity(options, ctx),
    );

  integrateCommand
    .command('cursor')
    .description(
      "Setup SonarQube integration for Cursor. This will configure the SonarQube MCP Server, install secrets scanning hooks, and configure Vortex analysis. Note: Cursor's cloud/background agents only pick up project-level hooks, not global ones.",
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate cursor' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateCursor(options, ctx));

  integrateCommand
    .command('opencode')
    .description(
      'Setup SonarQube integration for OpenCode. This will install secrets scanning hooks, configure Vortex analysis and MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate opencode' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateOpenCode(options, ctx));

  integrateCommand
    .command('devin')
    .description(
      'Setup SonarQube integration for Devin. This will install secrets scanning hooks, configure Vortex analysis and MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate devin' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateDevin(options, ctx));

  integrateCommand
    .command('pi')
    .description(
      'Setup SonarQube integration for Pi. This will install secrets scanning hooks, configure Vortex analysis and the SonarQube MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate pi' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integratePi(options, ctx));

  // Analyze code for quality and security issues
  const analyze = COMMAND_TREE.command('analyze')
    .description('Analyze code for quality and security issues')
    .rootHelp({
      category: 'verify',
      summary: 'Run secrets scan and Vortex analysis',
      expandSubcommands: true,
    })
    .showUpdateNotification()
    .enablePositionalOptions()
    .rejectUnknownSubcommands();

  analyze
    .command('secrets')
    .description('Scan files or stdin for hardcoded secrets')
    .rootHelp({ summary: 'Find hardcoded secrets' })
    .argument('[paths...]', 'File or directory paths to scan for secrets')
    .option('--stdin', 'Read from standard input instead of paths')
    .option(
      '--exclude <path>',
      'File or directory to skip (repeatable; exact path or directory prefix, no wildcards). Overrides the secrets.exclude config key',
      collectExcludeOption,
    )
    .addOption(
      new SonarOption(
        '--dangerous-show-secrets',
        'Ask sonar-secrets to report the raw value of each secret',
      ).hideHelp(),
    )
    .addOption(
      new SonarOption(
        '--show-skipped-files',
        'Ask sonar-secrets to list the files it skipped as test files',
      ).hideHelp(),
    )
    .authenticatedAction((ctx, paths: string[], options: AnalyzeSecretsOptions) =>
      analyzeSecrets(
        {
          paths: Array.isArray(paths) ? paths : [],
          stdin: options.stdin,
          exclude: options.exclude,
          dangerousShowSecrets: options.dangerousShowSecrets,
          showSkippedFiles: options.showSkippedFiles,
        },
        ctx,
      ),
    );

  // Shared option set for `analyze agentic` and `verify`.
  const sqaaFormatOption = formatOption(SQAA_FORMATS, 'text');

  const sqaaDepthOption = new SonarOption(
    '--depth <depth>',
    'Analysis depth: STANDARD (fast) or DEEP (cross-file). Default: STANDARD for one --file; DEEP otherwise.',
  ).choices(SQAA_DEPTH_CHOICES);

  // Options shared between the bare `analyze` command and its `agentic` subcommand.
  // `--branch` is intentionally excluded from the bare command.
  function applyBaseAgenticOptions(cmd: SonarCommand): SonarCommand {
    return cmd
      .option(
        '--file <path>',
        'Analyze specific file(s) instead of the git change set (repeatable)',
        collectSqaaFileOption,
      )
      .option('--staged', 'Analyze staged files only (git diff --cached)')
      .option('--base <ref>', 'Analyze files changed vs a branch or ref (e.g. main)')
      .option('-p, --project <project>', 'SonarQube project key (overrides auto-detected project)')
      .option('--force', 'Skip the large change set confirmation prompt')
      .addOption(sqaaDepthOption)
      .addOption(sqaaFormatOption);
  }

  function applySqaaOptions(
    cmd: SonarCommand,
    runOptions: AnalyzeSqaaRunOptions = {},
  ): SonarCommand {
    return applyBaseAgenticOptions(cmd)
      .option('--branch <branch>', 'Branch name for analysis context')
      .authenticatedAction((ctx, options: AnalyzeSqaaOptions) =>
        analyzeSqaa(options, ctx, runOptions),
      );
  }

  // Default action for `sonar analyze` (no subcommand): run all analyses (secrets + agentic).
  applyBaseAgenticOptions(analyze).authenticatedAction((ctx, options: AnalyzeAllOptions) =>
    analyzeAll(options, ctx),
  );

  const dependencyRisksFormatOption = formatOption(DEPENDENCY_RISKS_FORMATS, 'table');

  const dependencyRisksStatusFilterOption = new SonarOption(
    '--statuses <statuses>',
    'Filter issues by status\n' +
      '\n' +
      '  Raw:       new | open | confirm | accept | safe | fixed\n' +
      '  Presets:   active | to_fix | all\n' +
      '    active:  new, open, confirm\n' +
      '    to_fix:  new, open, confirm, accept\n' +
      '    all:     new, open, confirm, accept, safe, fixed\n' +
      '\n' +
      'Presets and raw statuses can be combined; the resulting set is the union.\n' +
      '\n' +
      'Examples:\n' +
      '    --statuses active\n' +
      '    --statuses new,confirm\n' +
      '    --statuses active,safe\n',
  ).default('active');

  const dependencyRisksMinSeverityOption = new SonarOption(
    '--min-severity <severity>',
    `Minimum severity level to include. Allowed values: ${SEVERITIES.join(', ')} (default: all severities)`,
  ).argParser((v) => {
    const upper = v.toUpperCase();
    if (!SEVERITIES.includes(upper as Severity)) {
      throw new InvalidArgumentError(`Allowed choices are ${SEVERITIES.join(', ')}.`);
    }
    return upper;
  });

  analyze
    .command('container')
    .description('Analyze a local container image with SonarQube Cloud Advanced Security')
    .rootHelp({ summary: 'Scan a local container image', cloudOnly: true })
    .argument(
      '<image>',
      'Docker or Podman image reference, Docker or OCI .tar archive, or OCI layout directory',
    )
    .addOption(
      new SonarOption('--container-engine <engine>', 'Engine to export a local image from').choices(
        CONTAINER_SCAN_ENGINES,
      ),
    )
    .option('--registry <host>', 'Override the image registry')
    .option('--repository <path>', 'Override the image repository')
    .option('--tag <tag>', 'Override the image tag')
    .addOption(
      new SonarOption('--timeout-secs <seconds>', 'Timeout in seconds per scanner operation')
        .argParser((value) => {
          const seconds = Number(value);
          if (!/^\d+$/.test(value) || !Number.isSafeInteger(seconds) || seconds < 1) {
            throw new InvalidArgumentError('Expected a positive integer.');
          }
          return seconds;
        })
        .default(DEFAULT_CONTAINER_TIMEOUT_SECS),
    )
    .addOption(
      new SonarOption(
        '--fail-on <severity>',
        'Fail when a finding reaches this severity (case-insensitive). Use none to disable the threshold',
      )
        .choices(CONTAINER_SCAN_SEVERITIES)
        .argParser((value) => {
          const severity = value.toLowerCase();
          if (!CONTAINER_SCAN_SEVERITIES.includes(severity as ContainerScanSeverity)) {
            throw new InvalidArgumentError(
              `Allowed choices are ${CONTAINER_SCAN_SEVERITIES.join(', ')}.`,
            );
          }
          return severity;
        })
        .default(DEFAULT_CONTAINER_FAIL_ON),
    )
    .addOption(formatOption(CONTAINER_SCAN_FORMATS, 'json'))
    .showUpdateNotification(isTableFormatOption)
    .addHelpText(
      'after',
      [
        '',
        'Examples:',
        '  $ sonar analyze container my-app:1.4.0',
        '  $ sonar analyze container my-app:1.4.0 --format table',
        '  $ sonar analyze container my-app:1.4.0 --container-engine podman',
        '  $ sonar analyze container ./my-image.tar --tag 1.4.0 --fail-on medium > container-scan.json',
      ].join('\n'),
    )
    .authenticatedAction((ctx, image: string, options: AnalyzeContainerOptions) =>
      analyzeContainer(image, options, ctx),
    );

  analyze
    .command('dependency-risks')
    .rootHelp({ summary: 'Find dependency risks and license violations' })
    .description('Analyze project dependencies for security and license risks')
    .option('-p, --project <project>', 'Project key (auto-detected when omitted)')
    .addOption(dependencyRisksFormatOption)
    .addOption(dependencyRisksStatusFilterOption)
    .addOption(dependencyRisksMinSeverityOption)
    .addHelpText('after', dependencyRisksExtraHelp)
    .authenticatedAction((ctx, options: AnalyzeDependencyRisksOptions) =>
      analyzeDependencyRisks(options, ctx),
    );

  applySqaaOptions(
    analyze
      .command('agentic')
      .description('Run server-side Vortex analysis. Limitations apply')
      .rootHelp({ summary: 'Run server-side analysis', requiresVortex: true }),
    { telemetryCallerCommand: SQAA_ANALYZE_AGENTIC_CALLER_COMMAND },
  );

  // Hidden compatibility alias for `sonar analyze`.
  applySqaaOptions(
    COMMAND_TREE.command('verify', { hidden: true })
      .description('Run server-side Vortex analysis')
      .stage(Stage.Deprecated({ sinceVersion: '0.14', replacement: 'sonar analyze' })),
    { telemetryCallerCommand: SQAA_VERIFY_CALLER_COMMAND },
  );

  // Trigger AI remediation for eligible issues (SonarQube Cloud only)
  COMMAND_TREE.command('remediate')
    .description('Trigger AI agent remediation for eligible issues (SonarQube Cloud only)')
    .rootHelp({
      category: 'solve',
      summary: 'Send issues to SonarQube Remediation Agent',
      cloudOnly: true,
    })
    .option(
      '-p, --project <project>',
      'SonarQube Cloud project key (overrides auto-detected project)',
    )
    .option(
      '--issues <issueIds>',
      'Comma-separated issue keys to remediate non-interactively (max 20). Required when stdin is not a TTY.',
    )
    .authenticatedAction((ctx, options: RemediateOptions) => remediate(options, ctx));

  COMMAND_TREE.command('init')
    .description(
      'Set up SonarQube for this project: log in, pick an organization and link an existing SonarQube project or create one bound to the repository',
    )
    .stage(Stage.Beta())
    .rootHelp({
      category: 'setup',
      summary: 'Set up SonarQube for this project',
      label: 'init',
    })
    .option('--path <directory>', 'Directory to onboard (default: current directory)')
    .option(
      '--non-interactive',
      'Never prompt: link the project found for the repository, or else create one bound to it; fail with a hint when neither is possible',
    )
    .option(
      '--monorepo',
      'Onboard several project roots: choose the folders in a tree, or name them with --root. Roots already in .sonar-config.json are reported as configured',
    )
    .option(
      '--root <path[=key]>',
      'With --monorepo: a project root relative to the repository root, optionally with its project key (generated when omitted), e.g. services/api=my_api. Repeatable; skips the folder tree',
      collectRoot,
    )
    .option(
      '--link [key]',
      'Link a directory to an existing project: the one found for the repository, or the one named by key. With --monorepo, never creates projects (name each root with --root <path>=<key>)',
    )
    .option(
      '--bind',
      'Create a project bound to the repository without prompting (SonarQube Cloud, organization linked to your DevOps platform). With --monorepo, a root whose project already exists is offered for linking, and fails when declined or without a terminal',
    )
    .option(
      '--dry-run',
      'Preview what init would do without changing anything. Requires being signed in already',
      false,
    )
    .showUpdateNotification((opts) => !opts.nonInteractive)
    .anonymousAction((ctx, options: InitOptions) => init(options, ctx));

  // Overwrites the single .sonar-config.json project binding, or with --monorepo
  // appends to (or updates) the `projects` array (barebones; UX will change)
  const linkCommand = COMMAND_TREE.command('link')
    .description('Link a project to the active connection in .sonar-config.json')
    .rootHelp({
      category: 'setup',
      summary: 'Link this directory to a project',
      label: 'link [project-key]',
    })
    .argument(
      '[projectKey]',
      'SonarQube project key (omit to pick one: a verified suggestion, or a search)',
    )
    .option(
      '--path <path>',
      'Path to the project root, relative to the repository root (default: the root, or picked interactively without a key)',
    )
    .option(
      '--monorepo',
      'Add or update this directory among the existing links instead of replacing them',
    )
    .addHelpText('after', linkExtraHelp)
    .authenticatedAction((ctx, projectKey: string | undefined, options: LinkOptions) =>
      link(projectKey, options, ctx),
    );

  linkCommand
    .command('list')
    .description('List linked projects at, under or enclosing a path as JSON, nearest first')
    .option('--path <path>', 'File or directory to list projects for (default: current directory)')
    .option('--pattern <regex>', 'Only list projects whose key or directory matches this regex')
    .addOption(pageOption)
    .addOption(
      new SonarOption('--page-size <page-size>', `Page size (1-${MAX_LINK_LIST_PAGE_SIZE})`)
        .default(DEFAULT_LINK_LIST_PAGE_SIZE)
        .argParser(parseInteger),
    )
    .authenticatedAction((ctx, options: LinkListOptions) => listLinks(options, ctx));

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

  // CLI-848/CLI-1113: local usage/value ledger. Alpha — not in public docs (see admin above).
  COMMAND_TREE.command('stats')
    .stage(Stage.Alpha)
    .description('Show what the CLI has caught or prevented for you')
    .addOption(
      new SonarOption('--since <window>', 'Time window: 7d|14d|30d|all')
        .choices(STATS_SINCE_CHOICES)
        .default('30d'),
    )
    .option('--json', 'Output as JSON for machine consumption')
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
    // `--format` carries a Commander-level default of 'text', so it is always set even
    // when only the deprecated `--json` flag was passed — `--json` flag should be checked first
    .showUpdateNotification(
      (opts) =>
        !opts.json && (typeof opts.format !== 'string' || opts.format.toLowerCase() !== 'json'),
    )
    .addOption(formatOption(SYSTEM_STATUS_VALID_FORMATS, 'text'))
    .addOption(
      new SonarOption('--json', 'Output as JSON for machine consumption').stage(
        Stage.Deprecated({ sinceVersion: '1.9', replacement: '--format json' }),
      ),
    )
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
    // pure status check — either the deprecated --status flag or the `update status`
    // subcommand — since neither must write anything.
    const retryGlobalIntegrationsMigration = async (
      thisCommand: Command,
      actionCommand: Command,
    ): Promise<void> => {
      if (thisCommand.opts().status || actionCommand.name() === 'status') {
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
      .addOption(
        new SonarOption('--status', 'Check for a newer version without installing').stage(
          Stage.Deprecated({ sinceVersion: '1.9', replacement: 'sonar update status' }),
        ),
      )
      .option('--force', 'Install the latest version even if already up to date')
      .anonymousAction((ctx, options: UpdateVersionOptions) => updateVersion(options, ctx))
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
      .anonymousAction((ctx, options: UpdateVersionOptions) => updateVersion(options, ctx))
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

  // Hidden callback command — internal handlers for agent and git hooks.
  // Shell hook scripts call `sonar hook <event>` to delegate all business logic to TypeScript.
  const hookCommand = COMMAND_TREE.command('hook', { hidden: true })
    .description('Internal hook handlers for agent and git hooks')
    .enablePositionalOptions()
    .anonymousAction(function (this: Command, _ctx) {
      this.outputHelp();
    });

  hookCommand
    .command('claude-pre-tool-use')
    .description('PreToolUse handler: scan files for secrets before agent reads them')
    .anonymousAction(handleHookInvocation(claudePreToolUse));

  hookCommand
    .command('copilot-pre-tool-use')
    .description(
      'PreToolUse handler for GitHub Copilot CLI: scan files for secrets before agent reads them',
    )
    .anonymousAction((ctx) => copilotPreToolUse(ctx));

  hookCommand
    .command('antigravity-pre-tool-use')
    .description(
      'PreToolUse handler for Antigravity: scan files for secrets before agent reads them',
    )
    .anonymousAction((ctx) => antigravityPreToolUse(ctx));

  hookCommand
    .command('claude-prompt-submit')
    .description('UserPromptSubmit handler: scan prompts for secrets before sending')
    .anonymousAction(handleHookInvocation((ctx) => agentPromptSubmit(ctx, 'claude')));

  hookCommand
    .command('codex-prompt-submit')
    .description('UserPromptSubmit handler for Codex: scan prompts for secrets before sending')
    .anonymousAction(handleHookInvocation(codexPromptSubmit));

  hookCommand
    .command('cursor-prompt-submit')
    .description('Cursor beforeSubmitPrompt handler: scan prompts for secrets before sending')
    .anonymousAction(handleHookInvocation(cursorPromptSubmit));

  hookCommand
    .command('cursor-pre-file-read')
    .description('Cursor beforeReadFile handler: scan files for secrets before agent reads them')
    .anonymousAction(handleHookInvocation(cursorPreFileRead));

  hookCommand
    .command('cursor-pre-tool-use')
    .description('Cursor preToolUse handler: scan Read tool targets for secrets before execution')
    .anonymousAction(handleHookInvocation(cursorPreToolUse));

  hookCommand
    .command('opencode-pre-tool-use')
    .description('OpenCode execute.before handler: scan files for secrets before agent reads them')
    .anonymousAction(handleHookInvocation(opencodePreToolUse));

  hookCommand
    .command('opencode-chat-message')
    .description('OpenCode prompt handler: mask secrets in a message before it is sent')
    .anonymousAction(handleHookInvocation(opencodeChatMessage));

  hookCommand
    .command('opencode-post-tool-use')
    .description(
      'OpenCode execute.after handler: run Vortex analysis after agent edits or writes a file',
    )
    .anonymousAction(handleHookInvocation(opencodePostToolUse));

  hookCommand
    .command('pi-pre-tool-use')
    .description('Pi tool_call handler: scan files for secrets before agent reads them')
    .anonymousAction(handleHookInvocation(piPreToolUse));

  hookCommand
    .command('pi-chat-message')
    .description('Pi message_end handler: mask secrets in a user message before it is sent')
    .anonymousAction(handleHookInvocation(piChatMessage));

  hookCommand
    .command('pi-post-tool-use')
    .description('Pi tool_result handler: run Vortex analysis after agent edits or writes a file')
    .anonymousAction(handleHookInvocation(piPostToolUse));

  hookCommand
    .command('claude-post-tool-use')
    .description('PostToolUse handler: run Vortex analysis after agent edits or writes a file')
    .option('--project <project>', 'Deprecated; the project key is resolved by discovery') // Accepted and ignored
    .anonymousAction(handleHookInvocation(agentPostToolUse));

  hookCommand
    .command('claude-post-tool-use-failure')
    .description(
      'PostToolUseFailure handler: forward the failed tool call to Vortex context augmentation',
    )
    .anonymousAction((ctx) => claudePostToolUseFailure(ctx));

  hookCommand
    .command(AGENT_ONBOARDING_HOOK)
    .description('Show pending SonarQube setup guidance at agent startup')
    .requiredOption('--agent <agent>', 'Coding agent protocol')
    .anonymousAction((ctx, options: { agent: string }) => agentOnboarding(ctx, options.agent));

  hookCommand
    .command('agent-session-start')
    .description('SessionStart/SubagentStart handler: inject Vortex context at agent session start')
    .requiredOption(
      '--agent <agent>',
      'Agent whose hook output envelope to emit (claude|codex|copilot|cursor|devin|pi)',
    )
    .anonymousAction(
      handleHookInvocation((ctx, options: { agent: string }) =>
        agentSessionStart(ctx, options.agent),
      ),
    );

  hookCommand
    .command('agent-secrets-masking')
    .description('Mask secrets in agent prompts or tool output')
    .requiredOption(
      '--agent <agent>',
      'Agent whose hook input and output format to use (codex|copilot)',
    )
    .anonymousAction(
      handleHookInvocation((ctx, options: { agent: string }) =>
        agentSecretsMasking(ctx, options.agent),
      ),
    );

  hookCommand
    .command('agent-stop')
    .description('Run deep Vortex analysis before an agent finishes')
    .requiredOption(
      '--agent <agent>',
      'Agent whose hook input and output format to use (claude|codex|copilot|cursor|devin|opencode|pi)',
    )
    .anonymousAction(
      handleHookInvocation((ctx, options: { agent: string }) => agentStop(ctx, options.agent)),
    );

  hookCommand
    .command('codex-post-tool-use')
    .description(
      'PostToolUse handler for Codex: run Vortex analysis on the git change set after apply_patch',
    )
    .option('--project <project>', 'Deprecated; the project key is resolved by discovery') // Accepted and ignored
    .anonymousAction(handleHookInvocation(codexPostToolUse));

  hookCommand
    .command('devin-post-tool-use')
    .description(
      'PostToolUse handler for Devin: run Vortex analysis after the agent edits or writes a file',
    )
    .anonymousAction(handleHookInvocation(devinPostToolUse));

  hookCommand
    .command('devin-pre-tool-use')
    .description('PreToolUse handler for Devin: scan files for secrets before agent reads them')
    .anonymousAction(handleHookInvocation(devinPreToolUse));

  hookCommand
    .command('devin-prompt-submit')
    .description('UserPromptSubmit handler for Devin: scan prompts for secrets before sending')
    .anonymousAction(handleHookInvocation(devinPromptSubmit));

  hookCommand
    .command('devin-subagent-start')
    .description(
      'PreToolUse handler for Devin: announce Vortex context at the start of a subagent task',
    )
    .anonymousAction(handleHookInvocation(devinSubagentStart));

  hookCommand
    .command('git-pre-commit')
    .description(
      'Git pre-commit handler: scan staged files for secrets, optionally scan dependency manifests for risks',
    )
    .option(
      '-p, --project <project>',
      'Project key for --dependency-risks; auto-detected when omitted',
    )
    .option(
      '--dependency-risks',
      'Also run a dependency-risks scan after the secrets scan (project key auto-detected when -p is omitted)',
    )
    .argument('[files...]', 'Changed files passed by pre-commit (pass_filenames: true)')
    .anonymousAction((ctx, files: string[] | undefined, options: GitPreCommitOptions) =>
      gitPreCommit(options, files ?? [], ctx),
    );

  hookCommand
    .command('git-pre-push')
    .description('Git pre-push handler: scan files in new commits for secrets')
    .option(
      '--remote-name <name>',
      "Remote being pushed to (git's first hook argument); scopes which commits count as already pushed",
    )
    .argument('[files...]', 'Changed files passed by pre-commit (pass_filenames: true)')
    .anonymousAction((ctx, files: string[] | undefined, options: GitPrePushOptions) =>
      gitPrePush(options, files ?? [], ctx),
    );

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

  const isOnboardingHook = (command: Command) =>
    command.name() === AGENT_ONBOARDING_HOOK && command.parent?.name() === 'hook';

  COMMAND_TREE.hook('preAction', async (_tree, actionCommand) => {
    if (isOnboardingHook(actionCommand)) return;
    // Safely: a throw from a Commander hook would abort the user's command.
    // Before Sentry init, which reads the telemetry opt-out this migrates.
    await runPostUpdateActionsSafely(postUpdateDeps);
  });

  // Defer Sentry initialization until a command action is about to run, so that
  // --help and --version don't pay for it (unknown commands do reach the root
  // action). The guard avoids re-initializing on nested commands.
  let sentryInitialized = false;
  COMMAND_TREE.hook('preAction', (_tree, actionCommand) => {
    if (sentryInitialized || isOnboardingHook(actionCommand)) return;
    sentryInitialized = true;
    initSentry();
  });

  COMMAND_TREE.hook('postAction', async (_thisCommand, actionCommand) => {
    if (isOnboardingHook(actionCommand)) return;
    const command = actionCommand as SonarCommand;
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
