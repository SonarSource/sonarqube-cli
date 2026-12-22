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

import { CommandFailedError } from '@/core/commands/command-error.ts';
import type { Console } from '@/core/ui/console.ts';

import { CloudImportPlan } from './cloud-import-plan.ts';
import type { ImportApiClient } from './import-api.ts';
import type { ImportBackend, ImportPlan } from './import-backend.ts';
import type { ImportOnboardingTelemetry } from './import-onboarding-telemetry.ts';
import type { OnlyPrivateProjects } from './repository-collection';
import { resolveAlmKey, type ResolvedOrg, resolveOrg, resolveRepos } from './resolve-options';
import type { ImportPlanOptions } from './types';

/** SonarQube Cloud: the org is the one tied to the active connection. */
export class CloudBackend implements ImportBackend {
  constructor(
    private readonly client: ImportApiClient,
    private readonly orgKey: string | undefined,
    private readonly serverUrl: string,
    private readonly resolvedOrg?: ResolvedOrg,
    private readonly onboarding?: ImportOnboardingTelemetry,
  ) {}

  async plan(options: ImportPlanOptions, console: Console): Promise<ImportPlan> {
    const {
      key: resolvedOrgKey,
      almKey: resolvedAlmKey,
      onlyPrivateProjectsEnabled,
    } = this.resolvedOrg ?? (await resolveOrg(this.client, this.orgKey));

    console.info(`Organization: ${resolvedOrgKey}`);

    const [almKey, privateProjectsAvailable] = await Promise.all([
      resolveAlmKey(this.client, resolvedOrgKey, resolvedAlmKey),
      this.client.organizations.hasPrivateProjectsEntitlement(resolvedOrgKey).match(
        (value) => value,
        (error) => {
          throw new CommandFailedError(
            `Failed to check private-projects entitlement for organization '${resolvedOrgKey}': ${error.message}`,
            { remediationHint: 'Check your network connection and authentication, then retry.' },
          );
        },
      ),
    ]);

    this.onboarding?.appImported(almKey);

    const onlyPrivateProjects: OnlyPrivateProjects = {
      enabled: onlyPrivateProjectsEnabled ?? false,
      available: privateProjectsAvailable,
    };

    const selection = await resolveRepos(this.client, resolvedOrgKey, almKey, onlyPrivateProjects, {
      ...options,
      nonInteractive: options.nonInteractive || process.env.CI === 'true' || !console.canPrompt(),
      console,
    });

    return new CloudImportPlan(this.client, resolvedOrgKey, almKey, this.serverUrl, selection);
  }
}
