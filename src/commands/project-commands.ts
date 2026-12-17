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
import { parseInteger } from '@/core/commands/params.ts';
import { type SonarCommand, SonarOption, Stage } from '@/core/commands/sonar-command.ts';
import { GENERIC_HTTP_METHODS } from '@/core/server/http-client.ts';
import { MAX_PAGE_SIZE } from '@/core/server/projects.ts';

import { registerAnalysisCommands } from './analysis-commands.ts';
import { apiCommand, type ApiCommandOptions, apiExtraHelpText } from './api/api.ts';
import { authLogin, type AuthLoginOptions } from './auth/login.ts';
import { authLogout, type AuthLogoutOptions } from './auth/logout.ts';
import { authOrg } from './auth/org.ts';
import {
  authStatus,
  type AuthStatusOptions,
  VALID_FORMATS as AUTH_STATUS_VALID_FORMATS,
} from './auth/status.ts';
import { formatOption, isTableFormatOption } from './command-options.ts';
import { importHandler, type ImportOptions } from './import';
import { collectProjectKeyOption } from './import/monorepo-projects.ts';
import { collectRepoOption } from './import/repo-option.ts';
import { init, type InitOptions } from './init';
import { INIT_DESCRIPTION, initExtraHelp } from './init/help.ts';
import { registerIntegrationCommands } from './integration-commands.ts';
import {
  DEFAULT_LINK_LIST_PAGE_SIZE,
  link,
  type LinkListOptions,
  type LinkOptions,
  listLinks,
  MAX_LINK_LIST_PAGE_SIZE,
  validateLinkRequest,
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

const DEFAULT_PAGE_SIZE = MAX_PAGE_SIZE;

const linkExtraHelp = `
'sonar link <projectKey>' links the repository root and replaces the existing links.
'sonar link <folder>=<projectKey>' links that folder and keeps the other links; name several
folders to link them in one run:
  sonar link services/api=api_project services/web=web_project
Folders are relative to the current directory and must be in the same git repository. Every
project must already exist: 'sonar link' never creates one. Linking a folder again updates its link.

Without arguments, in an interactive terminal, 'sonar link' first asks whether to link the
repository root (the default) or choose another folder. Linking the root alone replaces a single
existing link. Choosing another, or having several links already, opens a tree of the repository
root and folders at any depth (Tab ticks one; typing searches folder names). Each ticked folder
then gets a project, either one verified on the server or one found by search, and is added to the
existing links. Scripts and CI must pass the key.
'sonar link list --path <path>' lists the projects at, under or enclosing a file or directory.

A single link is saved as project in .sonar-config.json, several as the projects array.
`;

export function registerProjectCommands(COMMAND_TREE: SonarCommand): void {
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
    .anonymousAction((ctx, options: AuthLoginOptions) => authLogin(options, ctx));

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

  registerIntegrationCommands(COMMAND_TREE);

  registerAnalysisCommands(COMMAND_TREE);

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
    .usage('[folder...] [options]')
    .argument(
      '[folder...]',
      'Folders to set up, one SonarQube project each. Add =<key> to use an existing project (default: current folder)',
    )
    .description(INIT_DESCRIPTION)
    .stage(Stage.Beta())
    .rootHelp({
      category: 'setup',
      summary: 'Set up SonarQube for this project',
      label: 'init',
    })
    .addOption(
      new SonarOption(
        '--link [key]',
        'Use an existing project: the one found for this repo, or <key>',
      ).helpGroup('Project (choose one; without it, init asks):'),
    )
    .addOption(
      new SonarOption(
        '--bind',
        'Bind this repo: link its project if it exists, otherwise create one (default with --non-interactive)',
      ).helpGroup('Project (choose one; without it, init asks):'),
    )
    .addOption(
      new SonarOption('--dry-run', 'Preview the changes without making them. Sign in first'),
    )
    .option('--non-interactive', 'Never prompt. Stops with a hint when it needs an answer')
    .option('--dop-setting <key>', 'SonarQube Server: the DevOps platform setting to bind through')
    .addOption(new SonarOption('--path [directory]').hideHelp())
    .addOption(new SonarOption('--root [folder]').hideHelp())
    .addOption(new SonarOption('--monorepo').hideHelp())
    .addHelpText('after', initExtraHelp)
    .showUpdateNotification((opts) => !opts.nonInteractive)
    .anonymousAction((ctx, folders: string[], options: InitOptions) =>
      init({ ...options, folders }, ctx),
    );

  // A bare key overwrites the .sonar-config.json links; `<folder>=<key>` arguments add to or update them.
  const linkCommand = COMMAND_TREE.command('link')
    .description('Link a project to the active connection in .sonar-config.json')
    .rootHelp({
      category: 'setup',
      summary: 'Link this directory to a project',
      label: 'link [key|folder=key...]',
    })
    .argument(
      '[projectKeyOrFolders...]',
      'A project key for the repository root, or <folder>=<project-key> for each folder (omit to pick one: a verified suggestion, or a search)',
    )
    // Removed options stay declared so they fail with a hint; positional options keep `link list --path` its own.
    .enablePositionalOptions()
    .addOption(new SonarOption('--path [path]').hideHelp())
    .addOption(new SonarOption('--monorepo').hideHelp())
    .addHelpText('after', linkExtraHelp)
    .authenticatedAction((ctx, args: string[], options: LinkOptions) => link(args, options, ctx), {
      validate: (args: string[], options: LinkOptions) => validateLinkRequest(args, options),
    });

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
}
