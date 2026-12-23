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

import type { RecordedConnection } from '@/commands/analyze/sqaa-types.ts';
import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { normalizeServerUrl } from '@/core/host/keychain.ts';
import logger from '@/core/observability/logger.ts';
import { tryLoadState, updateState } from '@/core/state/state-manager.ts';
import { isWithinCooldown, ONE_DAY_MS } from '@/core/time/cooldown.ts';

function plainOrganization(organization: string | undefined): string | undefined {
  return organization && /^[\w.-]+$/.test(organization) ? organization : undefined;
}

// The recorded values come from repository files and end up in the agent's context, so nothing
// free-form is printed: an HTTP(S) origin only, never a path, and a plain organization key.
function describeRecorded(
  { serverUrl, organization }: RecordedConnection,
  activeUrl: string,
): string {
  const url = URL.parse(serverUrl);
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') {
    return 'another server';
  }
  const samePlace = url.origin === URL.parse(activeUrl)?.origin;
  const otherPath = samePlace && normalizeServerUrl(serverUrl) !== normalizeServerUrl(activeUrl);
  const server = otherPath ? `another server under ${url.origin}` : url.origin;
  const plain = plainOrganization(organization);
  return plain ? `${server} (organization ${plain})` : server;
}

/** The warning to show, or `undefined` when there is none to give or it was given within a day. */
export function takeOtherConnectionNotice(
  recorded: RecordedConnection,
  auth: ResolvedAuth,
): string | undefined {
  // The same server with no usable organization recorded is incomplete config, not another connection.
  if (
    !plainOrganization(recorded.organization) &&
    normalizeServerUrl(recorded.serverUrl) === normalizeServerUrl(auth.serverUrl)
  ) {
    return undefined;
  }
  const project = describeRecorded(recorded, auth.serverUrl);
  const active = auth.orgKey ? `${auth.serverUrl} (organization ${auth.orgKey})` : auth.serverUrl;
  const connections = `${project} ${active}`;
  const warned = tryLoadState()?.config.otherConnectionNotices?.[connections];
  if (isWithinCooldown(warned, ONE_DAY_MS)) {
    return undefined;
  }
  try {
    updateState((state) => {
      state.config.otherConnectionNotices = {
        ...state.config.otherConnectionNotices,
        [connections]: new Date().toISOString(),
      };
    });
  } catch (err) {
    logger.debug(`Failed to record other-connection notice: ${(err as Error).message}`);
  }
  return `Vortex analysis was skipped: this project uses ${project}, but you are connected to ${active}. Run 'sonar auth login' if you trust the project's server.`;
}

/** Hook context reaches the agent, not the user. */
export function relayToUser(notice: string): string {
  return `Tell the user: ${notice}`;
}
