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

import {
  CommandFailedError,
  type CommandFailedErrorOptions,
  InvalidOptionError,
} from '@/core/commands/command-error.ts';
import { getImportPatPollIntervalMs, getImportPatWaitTimeoutMs } from '@/core/config-constants.ts';
import { waitInBrowser } from '@/core/host/browser.ts';
import { AccessDeniedError } from '@/core/server/errors.ts';
import { HTTP_STATUS_FORBIDDEN, HTTP_STATUS_NOT_FOUND } from '@/core/server/http-constants.ts';
import { fetchServerVersion } from '@/core/server/server-info.ts';
import type { Console } from '@/core/ui/console.ts';

import type { DopRepository } from './import-api.ts';
import type { ImportBackend, ImportPlan } from './import-backend.ts';
import type { OnlyPrivateProjects } from './repository-collection';
import { type RepoResolution, selectRepos, validateSelectionOptions } from './resolve-options';
import { guardAzureSignIn } from './server/azure-sign-in.ts';
import { buildConnectUrl, reconnectUrl } from './server/connect-url.ts';
import type { PatStatus } from './server/pat-status.ts';
import { SUPPORTED_PLATFORMS } from './server/platforms.ts';
import {
  DOP_PLATFORM_LABELS,
  type DopSetting,
  type PatProbe,
  type ServerImportApiClient,
  ServerImportUnavailableError,
} from './server/server-import-api.ts';
import { ServerImportPlan } from './server/server-import-plan.ts';
import type { PlatformSupport, ServerRepository } from './server/server-repository.ts';
import { waitForPat } from './server/wait-for-pat.ts';
import type { ImportOptions, ImportPlanOptions } from './types';

/** Every repository is selectable: SonarQube Server has no per-organization visibility rule. */
const NO_VISIBILITY_RESTRICTION: OnlyPrivateProjects = { enabled: false, available: true };

const NETWORK_HINT = 'Check your network connection and authentication, then retry.';

export class ServerImportDeclinedError extends CommandFailedError {}

interface ServerBackendOptions {
  command?: string;
  confirmPatConnection?: () => Promise<boolean>;
}

/** SonarQube Server: repositories come from a DevOps platform setting the user has connected to. */
export class ServerBackend implements ImportBackend {
  constructor(
    private readonly api: ServerImportApiClient,
    private readonly serverUrl: string,
    private readonly context: ServerBackendOptions = {},
  ) {}

  async plan(options: ImportPlanOptions, console: Console): Promise<ImportPlan> {
    const { setting } = await this.prepare(options, console);
    const label = DOP_PLATFORM_LABELS[setting.type];

    const support = SUPPORTED_PLATFORMS[setting.type];
    if (!support) {
      throw new CommandFailedError(
        `Importing from ${label} is not supported yet. Support for more DevOps platforms is being added.`,
      );
    }

    const repositories = new Map<string, ServerRepository>();
    const selection = await this.selectRepositories(
      setting,
      support,
      repositories,
      options,
      console,
    );
    return new ServerImportPlan(this.api, this.serverUrl, setting, repositories, selection);
  }

  /** Checks prerequisites without opening a browser when previewing onboarding. */
  async prepare(
    options: ImportPlanOptions,
    console: Console,
    dryRun = false,
  ): Promise<{ setting: DopSetting; authorizationNeeded: boolean }> {
    validateSelectionOptions({ ...options, nonInteractive: !canPrompt(options, console) });
    await this.api.requireSupportedVersion(this.context.command);
    const settings = await this.loadSettings();
    const setting = await selectSetting(settings, options, console);
    console.info(`DevOps platform: ${setting.key} (${DOP_PLATFORM_LABELS[setting.type]})`);
    // A non-interactive preview must enforce the same token prerequisite as execution.
    if (dryRun && canPrompt(options, console)) {
      return { setting, authorizationNeeded: (await this.statusOf(setting)).status !== 'valid' };
    }
    await this.requireConnectedPat(setting, options, console);
    return { setting, authorizationNeeded: false };
  }

  /** Lists the platform's repositories page by page, recording each in `repositories`, and applies the user's selection. */
  private selectRepositories(
    setting: DopSetting,
    support: PlatformSupport,
    repositories: Map<string, ServerRepository>,
    options: ImportPlanOptions,
    console: Console,
  ): Promise<RepoResolution> {
    const listed = support.listRepositories(this.api, setting, options.repo);
    const fetchServerPage =
      setting.type === 'azure'
        ? guardAzureSignIn(
            listed,
            buildConnectUrl(this.serverUrl, setting, { resetPat: true }),
            this.context.command,
          )
        : listed;
    const reportedWarnings = new Set<string>();
    return selectRepos(
      {
        fetchPage: async (pageIndex, pageSize) => {
          const page = await fetchServerPage(pageIndex, pageSize);
          for (const repository of page.repositories) {
            repositories.set(repository.id, repository);
          }
          for (const warning of page.warnings ?? []) {
            if (!reportedWarnings.has(warning)) console.warn(warning);
            reportedWarnings.add(warning);
          }
          return {
            repositories: page.repositories.map(toDopRepository),
            total: page.total,
            incomplete: (page.warnings?.length ?? 0) > 0,
          };
        },
        scope: 'this DevOps platform',
        platformScope: 'this DevOps platform',
        noRepositoriesHint:
          'The personal access token may not see any repository, or the DevOps platform connection may need to be reconfigured.',
        notFoundHint:
          'Check that the repository path(s) are correct and visible to your personal access token.',
        almKey: undefined,
        onlyPrivateProjects: NO_VISIBILITY_RESTRICTION,
      },
      { ...options, nonInteractive: !canPrompt(options, console), console },
    );
  }

  private async loadSettings(): Promise<DopSetting[]> {
    try {
      return await this.api.listDopSettings();
    } catch (error) {
      throw await this.mapDopSettingsError(error);
    }
  }

  private async mapDopSettingsError(error: unknown): Promise<unknown> {
    if (error instanceof AccessDeniedError && error.status === HTTP_STATUS_NOT_FOUND) {
      const version = await fetchServerVersion(this.serverUrl).catch(() => undefined);
      const detected = version ? ` Detected server version: ${version}.` : '';
      return new ServerImportUnavailableError(
        `This SonarQube Server does not support importing repositories (the DevOps platform settings API was not found).${detected}`,
        { remediationHint: 'Upgrade SonarQube Server, then retry.' },
      );
    }
    return mapRequestError(error, 'list the configured DevOps platforms');
  }

  /**
   * Returns once the caller has a working personal access token for `setting`. When the run can
   * prompt it waits for the user to connect one in the browser; otherwise it ends the run.
   */
  private async requireConnectedPat(
    setting: DopSetting,
    options: ImportOptions,
    console: Console,
  ): Promise<void> {
    const { status, emptyListing } = await this.statusOf(setting);
    if (status === 'valid') {
      return;
    }
    const label = DOP_PLATFORM_LABELS[setting.type];
    const url = this.reconnectUrl(setting, status);
    const problem =
      status === 'missing'
        ? `No personal access token is connected for ${label} setting '${setting.key}'.`
        : this.rejectedProblem(setting, emptyListing);
    if (!canPrompt(options, console)) {
      throw new CommandFailedError(problem, {
        remediationHint: `Connect it at ${url}, then run '${this.context.command ?? 'sonar import'}' again.`,
      });
    }

    if (this.context.confirmPatConnection && !(await this.context.confirmPatConnection())) {
      throw new ServerImportDeclinedError('DevOps platform token connection declined.');
    }

    console.info(`${problem} Connect it in your browser:`);
    console.print(url);
    await waitInBrowser(url, console, (stepConsole) =>
      stepConsole.withSpinner(
        `Waiting for the ${label} personal access token to be connected`,
        () => this.waitForConnectedPat(setting, status, emptyListing, url, problem),
      ),
    );
    console.discreetSuccess(
      `Personal access token connected for ${label} setting '${setting.key}'.`,
    );
  }

  private async waitForConnectedPat(
    setting: DopSetting,
    initial: Exclude<PatStatus, 'valid'>,
    initialEmptyListing: boolean,
    url: string,
    problem: string,
  ): Promise<void> {
    const label = DOP_PLATFORM_LABELS[setting.type];
    const abort = new AbortController();
    const onSigint = () => {
      abort.abort();
    };
    process.on('SIGINT', onSigint);
    let emptyListing = initialEmptyListing;
    let result;
    try {
      result = await waitForPat({
        check: async () => {
          const checked = await this.statusOf(setting);
          emptyListing = checked.emptyListing;
          return checked.status;
        },
        initial,
        intervalMs: getImportPatPollIntervalMs(),
        timeoutMs: getImportPatWaitTimeoutMs(),
        signal: abort.signal,
      });
    } finally {
      process.off('SIGINT', onSigint);
    }

    const rerun = `run '${this.context.command ?? 'sonar import'}' again.`;
    switch (result) {
      case 'valid':
        return;
      case 'invalid':
        throw new CommandFailedError(this.rejectedProblem(setting, emptyListing), {
          remediationHint: `Reconnect it at ${this.reconnectUrl(setting, 'invalid')}, then ${rerun}`,
        });
      case 'timeout':
        throw new CommandFailedError(
          `Timed out waiting for the ${label} personal access token to be connected.`,
          { remediationHint: `Connect it at ${url}, then ${rerun}` },
        );
      case 'aborted':
        throw new CommandFailedError(`Stopped waiting. ${problem}`, {
          remediationHint: `Connect it at ${url}, then ${rerun}`,
        });
    }
  }

  /**
   * GitHub answers a dead or expired token, or an app installed nowhere the user can see, with a
   * successful but empty organizations listing, and its web flow authorizes again on every visit.
   * So a valid probe with no organizations is treated like a rejected token: the user goes through
   * the browser, and the wait ends once organizations show up.
   */
  private async statusOf(
    setting: DopSetting,
  ): Promise<{ status: PatStatus; emptyListing: boolean }> {
    const probe = await this.probeOf(setting);
    const emptyListing =
      setting.type === 'github' && probe.status === 'valid' && probe.organizationCount === 0;
    return { status: emptyListing ? 'invalid' : probe.status, emptyListing };
  }

  private rejectedProblem(setting: DopSetting, emptyListing: boolean): string {
    if (setting.type === 'github' && emptyListing) {
      return `GitHub returned no organizations for setting '${setting.key}': its authorization is missing or has expired, or the GitHub App is not installed for your GitHub account.`;
    }
    const label = DOP_PLATFORM_LABELS[setting.type];
    return `The personal access token for ${label} setting '${setting.key}' was rejected by ${label}.`;
  }

  private reconnectUrl(setting: DopSetting, status: PatStatus): string {
    return reconnectUrl(this.serverUrl, setting, status);
  }

  private async probeOf(setting: DopSetting): Promise<PatProbe> {
    try {
      return setting.type === 'github'
        ? await this.api.probeGithubPat(setting.key)
        : { status: await this.api.checkPat(setting.key) };
    } catch (error) {
      if (error instanceof AccessDeniedError && error.status === HTTP_STATUS_NOT_FOUND) {
        throw new CommandFailedError(
          `Could not check the personal access token for DevOps platform setting '${setting.key}': the server answered 404.`,
          {
            remediationHint:
              'The setting may have been removed (run the command again to pick another one), or this SonarQube Server version may not offer the token check (every setting then answers 404: check the server version).',
          },
        );
      }
      throw mapRequestError(error, 'check the personal access token');
    }
  }
}

function toDopRepository(repository: ServerRepository): DopRepository {
  const bound = repository.boundProjectKey;
  return {
    id: repository.id,
    name: repository.name,
    slug: repository.slug,
    private: false,
    archived: false,
    boundProjectIds: bound ? [bound] : [],
    importedInCurrentOrg: bound !== undefined,
  };
}

function mapRequestError(error: unknown, action: string): unknown {
  if (error instanceof AccessDeniedError && error.status === HTTP_STATUS_FORBIDDEN) {
    return new CommandFailedError(
      "You need the 'Create Projects' permission to import repositories.",
      {
        remediationHint:
          "Ask a SonarQube administrator to grant you the global 'Create Projects' permission.",
      },
    );
  }
  if (error instanceof Error) {
    const options: CommandFailedErrorOptions = { remediationHint: NETWORK_HINT };
    return new CommandFailedError(`Failed to ${action}: ${error.message}`, options);
  }
  return error;
}

/** Whether the run may stop and ask the user something. */
function canPrompt(options: ImportOptions, console: Console): boolean {
  return (
    console.canPrompt() &&
    !options.nonInteractive &&
    process.env.CI !== 'true' &&
    Boolean(process.stdin.isTTY || process.env.SONARQUBE_CLI_MOCK_TTY)
  );
}

async function selectSetting(
  settings: DopSetting[],
  options: ImportOptions,
  console: Console,
): Promise<DopSetting> {
  if (settings.length === 0) {
    throw new ServerImportUnavailableError(
      'No DevOps platform integration is configured on this SonarQube Server.',
      {
        remediationHint:
          'A SonarQube administrator must configure one under Administration > DevOps Platform Integration, then retry.',
      },
    );
  }

  const keys = settings.map((setting) => setting.key).join(', ');

  if (options.dopSetting !== undefined) {
    const chosen = settings.find((setting) => setting.key === options.dopSetting);
    if (!chosen) {
      throw new InvalidOptionError(
        `No DevOps platform setting has the key '${options.dopSetting}'.`,
        `Available keys: ${keys}.`,
      );
    }
    return chosen;
  }

  if (settings.length === 1) {
    return settings[0];
  }

  if (!canPrompt(options, console)) {
    throw new InvalidOptionError(
      'Several DevOps platform settings are configured: pass --dop-setting <key> to choose one.',
      `Available keys: ${keys}.`,
    );
  }

  return console
    .selectPromptResult(
      'Which DevOps platform do you want to import from?',
      settings.map((setting) => ({
        value: setting,
        label: `${setting.key} (${DOP_PLATFORM_LABELS[setting.type]})`,
      })),
    )
    .onCancellation('DevOps platform selection cancelled')
    .orThrow();
}
