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

import { ImportApiClient } from '@/commands/import/import-api.ts';
import {
  OrganizationImportPermissionError,
  type ResolvedOrg,
  resolveOrg,
} from '@/commands/import/resolve-options.ts';

import type { DetectDeps } from './detect.ts';

/** An optional bind may be unavailable while an existing project can still be linked. */
export async function resolveBindingOrganization({
  auth,
  http,
  intent,
  console,
}: DetectDeps): Promise<ResolvedOrg | undefined> {
  try {
    return await resolveOrg(new ImportApiClient(http), auth.orgKey);
  } catch (error) {
    if (intent?.kind === 'bind' || !(error instanceof OrganizationImportPermissionError)) {
      throw error;
    }
    console.info(`${error.message} Continuing with existing projects only.`, 'stderr');
    return undefined;
  }
}
