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

import { createHash } from 'node:crypto';

import { ENV_ORG, ENV_SERVER, ENV_TOKEN, type ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import {
  authMatchesRecordedServer,
  type RecordedConnection,
} from '@/core/auth/recorded-connection.ts';
import { normalizeServerUrl } from '@/core/host/keychain.ts';
import logger from '@/core/observability/logger.ts';
import { isValidServerUrl } from '@/core/server/server-url-validation.ts';
import { tryLoadState, updateState } from '@/core/state/state-manager.ts';
import { isWithinCooldown, ONE_DAY_MS } from '@/core/time/cooldown.ts';

// The recorded values come from repository files and can reach an agent's context, so nothing
// free-form is printed: an HTTP(S) origin only, never a path, and a plain organization key.
// A leading dash would read as an option in the suggested command; SonarQube Cloud keys stop at 255.
function plainOrganization(organization: string | undefined): string | undefined {
  return organization && /^\w[\w.-]{0,254}$/.test(organization) ? organization : undefined;
}

// RFC 1035 limits.
const DNS_NAME_MAX_LENGTH = 253;
const DNS_LABEL_MAX_LENGTH = 63;

function fitsDns(hostname: string): boolean {
  return (
    hostname.length <= DNS_NAME_MAX_LENGTH &&
    /^[a-z0-9.-]+$/i.test(hostname) &&
    hostname.split('.').every((label) => label.length <= DNS_LABEL_MAX_LENGTH)
  );
}

function describeRecorded({ serverUrl, organization }: RecordedConnection, activeUrl: string) {
  const url = isValidServerUrl(serverUrl) ? new URL(serverUrl) : undefined;
  if (!url || !fitsDns(url.hostname)) {
    return 'another server';
  }
  const server =
    url.origin === URL.parse(activeUrl)?.origin ? `another server under ${url.origin}` : url.origin;
  const plain = plainOrganization(organization);
  return plain ? `${server} (organization ${plain})` : server;
}

/** `organization` is set when only the organization differs. */
function nextStep(auth: ResolvedAuth, organization: string | undefined): string {
  if (organization) {
    return auth.comesFromEnv()
      ? `Set ${ENV_ORG} to ${organization} to switch.`
      : `Run 'sonar auth org ${organization}' to switch.`;
  }
  return auth.comesFromEnv()
    ? `Your connection comes from environment variables: change or unset ${ENV_TOKEN}, ${ENV_SERVER} and ${ENV_ORG} if you trust the project's server.`
    : "Run 'sonar auth login' if you trust the project's server.";
}

/** False when the pair was reported within a day. Checked again under the state lock, as hooks run in parallel. */
function claimNotice(pair: string): boolean {
  // Hashed so that state.json never stores text taken from a repository.
  const connections = createHash('sha256').update(pair).digest('hex').slice(0, 16);
  const warned = tryLoadState()?.config.otherConnectionNotices?.[connections];
  if (isWithinCooldown(warned, ONE_DAY_MS)) {
    return false;
  }
  try {
    return updateState((state) => {
      const recent = Object.fromEntries(
        Object.entries(state.config.otherConnectionNotices ?? {}).filter(([, at]) =>
          isWithinCooldown(at, ONE_DAY_MS),
        ),
      );
      const claimed = !Object.hasOwn(recent, connections);
      if (claimed) recent[connections] = new Date().toISOString();
      state.config.otherConnectionNotices = recent;
      return claimed;
    });
  } catch (err) {
    logger.debug(`Failed to record other-connection notice: ${(err as Error).message}`);
    return true;
  }
}

/** The warning to show, or `undefined` when there is none to give or it was given within a day. */
export function takeOtherConnectionNotice(
  recorded: RecordedConnection,
  auth: ResolvedAuth,
): string | undefined {
  const activeUrl = normalizeServerUrl(auth.serverUrl);
  const sameServer = authMatchesRecordedServer(auth, recorded.serverUrl);
  const organization = sameServer ? plainOrganization(recorded.organization) : undefined;
  // The same server with no usable organization recorded is incomplete config, not another connection.
  if (sameServer && !organization) {
    return undefined;
  }
  const project = organization
    ? `organization ${organization}`
    : describeRecorded(recorded, activeUrl);
  const active = auth.orgKey ? `${activeUrl} (organization ${auth.orgKey})` : activeUrl;
  if (!claimNotice(`${project} ${active}`)) {
    return undefined;
  }
  return `Vortex analysis was skipped: this project uses ${project}, but you are connected to ${active}. ${nextStep(auth, organization)}`;
}
