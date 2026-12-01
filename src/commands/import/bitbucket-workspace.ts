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

import type { ImportApiClient } from './import-api.ts';

export async function resolveBitbucketWorkspace(
  client: ImportApiClient,
  orgKey: string,
): Promise<string | undefined> {
  const binding = await client.organizations.getOrganizationBinding(orgKey).match(
    (value) => value,
    (error) => {
      throw new CommandFailedError(
        `Failed to verify the linked Bitbucket workspace: ${error.message}`,
        {
          remediationHint: 'Check your connection and retry, or run sonar init --link <key>.',
        },
      );
    },
  );
  if (binding?.devOpsPlatform.trim().toLowerCase() !== 'bitbucket' || !binding.devOpsPlatformUrl)
    return undefined;
  try {
    const url = new URL(binding.devOpsPlatformUrl);
    // Only the host and path identify the workspace; this URL is never requested.
    if (url.protocol !== 'https:' || url.hostname !== 'bitbucket.org' || url.port) {
      return undefined;
    }
    const segments = url.pathname.slice(1).split('/');
    if (segments.at(-1) === '') segments.pop();
    return segments.length === 1 && segments[0] ? segments[0] : undefined;
  } catch {
    return undefined;
  }
}
