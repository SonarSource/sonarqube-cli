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

// Every SonarQube API call `sonar import` makes, in one place next to the command.
//
// Repository listing and project provisioning are import-specific and live here. The
// organization lookups are shared, so `OrganizationsClient` is exposed as a field rather
// than re-declared method by method.

import { CommandFailedError } from '@/core/commands/command-error.ts';
import logger from '@/core/observability/logger.ts';
import { BadRequestError } from '@/core/server/errors.ts';
import type { SonarHttpClient } from '@/core/server/http-client.ts';
import { OrganizationsClient } from '@/core/server/organizations.ts';
import { ProjectsClient } from '@/core/server/projects.ts';

import type { MonorepoProject } from './monorepo-projects.ts';

export interface DopRepository {
  id: string;
  name: string;
  slug: string;
  private: boolean;
  archived: boolean;
  boundProjectIds: string[];
  importedInCurrentOrg: boolean;
}

/** `unknown` means the check itself failed, which says nothing about whether Autoscan applies. */
export type AutoscanEligibility = 'eligible' | 'ineligible' | 'unknown';

export interface ProvisionedProject {
  projectKey: string;
}

/**
 * A `provision_monorepo_projects` call that created every project. Refused projects never come
 * back here: the server answers HTTP 400 and lists them in `errors` (see `monorepo-provision-errors.ts`).
 */
export interface MonorepoProvisionResult {
  projects?: ProvisionedProject[];
}

export class ImportApiClient {
  /** Server-enforced max `pageSize` for `/dop-translation/dop-repositories`. */
  static readonly DOP_REPOSITORIES_MAX_PAGE_SIZE = 50;

  /** One instance for the whole run, so its organization cache is shared across lookups. */
  readonly organizations: OrganizationsClient;
  readonly projects: ProjectsClient;
  private readonly client: SonarHttpClient;

  constructor(client: SonarHttpClient) {
    this.client = client;
    this.organizations = new OrganizationsClient(client);
    this.projects = new ProjectsClient(client);
  }

  get isCloud(): boolean {
    return this.client.isCloud;
  }

  /**
   * Fetch one page of repositories visible to an organization's bound DevOps platform via
   * `/dop-translation/dop-repositories` (SonarQube Cloud only, region-specific API host).
   */
  async fetchDopRepositoriesPage(
    organizationId: string,
    pageIndex: number,
    pageSize: number,
  ): Promise<{ repositories: DopRepository[]; total: number }> {
    const endpoint = '/dop-translation/dop-repositories';
    const result = await this.client
      .get<{
        repositories: DopRepository[];
        page: { total: number };
      }>(endpoint, { organizationId, pageIndex, pageSize })
      .orThrow();
    return { repositories: result.repositories, total: result.page.total };
  }

  /**
   * Create (provision) a SonarQube project bound to a single DevOps platform repository via the
   * legacy `POST /api/alm_integration/provision_projects` endpoint (SonarQube Cloud only). This
   * has not migrated to the newer `dop-translation` family yet.
   *
   * `installationKey` must already be in the ALM-specific format the server expects (e.g.
   * `<slug>|<id>` for GitHub, plain `id` for other platforms).
   */
  provisionProject(
    organization: string,
    installationKey: string,
  ): Promise<{ projects: ProvisionedProject[] }> {
    return this.client
      .postFormJson<{ projects: ProvisionedProject[] }>('/api/alm_integration/provision_projects', {
        organization,
        installationKeys: installationKey,
      })
      .mapErr((error) => {
        if (!(error instanceof BadRequestError) || error.errors.length < 2) return error;
        const messages = [...new Set([error.message, ...error.errors])];
        return new CommandFailedError(messages.join('; '), { cause: error });
      })
      .orThrow();
  }

  /**
   * Create several projects bound to the same repository via
   * `POST /api/alm_integration/provision_monorepo_projects` (SonarQube Cloud only). The response
   * lists what was created and what was refused, so a partly failed batch is not an error here.
   */
  provisionMonorepoProjects(
    organization: string,
    installationKey: string,
    projects: MonorepoProject[],
  ): Promise<MonorepoProvisionResult> {
    return this.client
      .post<MonorepoProvisionResult>('/api/alm_integration/provision_monorepo_projects', {
        organization,
        projects: projects.map(({ projectKey, projectName }) => ({
          projectKey,
          projectName,
          installationKey,
        })),
      })
      .orThrow();
  }

  /**
   * Provision the project for one repository and request its Autoscan eligibility. Resolves to
   * the new project key and automatic-analysis status; rejects when the server created no project.
   */
  async importRepository(
    organization: string,
    installationKey: string,
  ): Promise<{ projectKey: string; automaticAnalysis: AutoscanEligibility }> {
    const result = await this.provisionProject(organization, installationKey);
    if (result.projects.length === 0) {
      throw new CommandFailedError(
        'provision_projects returned no project: the repository may already be bound, or ' +
          'the installation key was rejected by the server.',
      );
    }
    const { projectKey } = result.projects[0];
    const automaticAnalysis = await this.requestAutoscanEligibility(projectKey);
    return { projectKey, automaticAnalysis };
  }

  /**
   * Request SonarQube Cloud Autoscan eligibility/auto-enable for a newly provisioned project.
   * Best-effort: swallows failures so a hiccup here never fails the enclosing `sonar import` run.
   */
  requestAutoscanEligibility(projectKey: string): Promise<AutoscanEligibility> {
    return this.client
      .get<{ eligible?: boolean } | undefined>('/api/autoscan/eligibility', {
        autoEnable: true,
        ignoreCache: false,
        projectKey,
      })
      .match(
        // Only a boolean verdict is trusted; any other body must not read as "analyze in CI".
        (result): AutoscanEligibility => {
          if (typeof result?.eligible !== 'boolean') return 'unknown';
          return result.eligible ? 'eligible' : 'ineligible';
        },
        (error): AutoscanEligibility => {
          logger.debug('Failed to request autoscan eligibility', error);
          return 'unknown';
        },
      );
  }
}
