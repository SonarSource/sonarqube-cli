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

import { isValidServerUrl } from '@/core/auth/auth-resolver.ts';
import { CommandFailedError, InvalidOptionError } from '@/core/commands/command-error.ts';
import { type CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import {
  deleteToken,
  generateKeychainAccount,
  getToken,
  normalizeServerUrl,
} from '@/core/host/keychain.ts';
import { INVALID_SERVER_URL_MESSAGE } from '@/core/server/server-url-validation.ts';
import type { AuthConnection } from '@/core/state/state.ts';
import { getActiveConnection, removeConnection } from '@/core/state/state-manager.ts';
import { loadState, updateState, withAuthLock } from '@/core/state/state-repository.ts';
import type { Console } from '@/core/ui/console.ts';

import { httpsTokenDowngradeTarget } from './persist-login.ts';
import {
  reportRevokeServerTokenOutcome,
  revokeServerTokenIfPossible,
} from './revoke-server-token.ts';

export interface AuthLogoutOptions {
  server?: string;
}

export async function authLogout(
  ctx: CommandInvocationContext,
  options: AuthLogoutOptions = {},
): Promise<void> {
  if (options.server !== undefined && !isValidServerUrl(options.server)) {
    throw new InvalidOptionError(INVALID_SERVER_URL_MESSAGE);
  }
  const { console } = ctx;
  const state = loadState();
  const requestedServer =
    options.server === undefined ? undefined : normalizeServerUrl(options.server);
  const selected =
    requestedServer === undefined
      ? getActiveConnection(state)
      : state.auth.connections.find(
          (connection) => normalizeServerUrl(connection.serverUrl) === requestedServer,
        );

  if (selected === undefined || (options.server === undefined && !state.auth.isAuthenticated)) {
    console.print(
      options.server === undefined
        ? 'You are already logged out.'
        : 'No saved connection matches this server.',
    );
    return;
  }

  const server = selected.serverUrl;
  const org = selected.orgKey;
  const account = generateKeychainAccount(server);
  const onAccount = (connection: AuthConnection) =>
    generateKeychainAccount(connection.serverUrl) === account;
  const connections = state.auth.connections.filter(onAccount);
  const targets = options.server === undefined ? [selected] : connections;
  const saved = new Map(connections.map((c) => [c.id, c.authenticatedAt]));
  const hasNewOwner = () =>
    loadState().auth.connections.some((c) => onAccount(c) && saved.get(c.id) !== c.authenticatedAt);

  const token = await revokeTokenBeforeLogout(selected, connections, hasNewOwner, console);
  const removed = await withAuthLock(async () => {
    const newer = hasNewOwner();
    if (!newer) {
      const currentToken = await readLogoutToken(server, console);
      if (currentToken != null && currentToken !== token) return false;
      if (currentToken != null) await deleteLocalToken(server, console);
    }
    return removeSavedConnections(targets) && !newer;
  });

  if (!removed) {
    console.warn('Authentication changed during logout. The newer connection was kept in state.');
    return;
  }

  const displayServerLogout =
    selected.type === 'cloud' && org !== undefined ? `${server} (${org})` : server;
  console.success(`Logged out from: ${displayServerLogout}`);
}

async function deleteLocalToken(server: string, console: Console): Promise<void> {
  try {
    await deleteToken(server);
  } catch (err) {
    console.warn(
      `Could not delete the local token: ${(err as Error).message}. Continuing with local logout.`,
    );
  }
}

function removeSavedConnections(connections: AuthConnection[]): boolean {
  try {
    return updateState((latest) => {
      let allRemoved = true;
      for (const saved of connections) {
        const current = latest.auth.connections.find((connection) => connection.id === saved.id);
        if (current === undefined) continue;
        if (current.authenticatedAt === saved.authenticatedAt) removeConnection(latest, saved.id);
        else allRemoved = false;
      }
      return allRemoved;
    });
  } catch (error) {
    throw new CommandFailedError(`Logout state could not be updated: ${String(error)}`);
  }
}

async function readLogoutToken(server: string, console: Console) {
  try {
    return await getToken(server, { fresh: true });
  } catch (err) {
    console.warn(
      `Could not read the local token: ${(err as Error).message}. Continuing with local logout.`,
    );
    return undefined;
  }
}

async function revokeTokenBeforeLogout(
  connection: AuthConnection,
  savedConnections: readonly AuthConnection[],
  hasNewOwner: () => boolean,
  console: Console,
): Promise<string | null | undefined> {
  const token = await withAuthLock(async () =>
    hasNewOwner() ? undefined : readLogoutToken(connection.serverUrl, console),
  );
  if (httpsTokenDowngradeTarget(savedConnections, connection.serverUrl) !== undefined) {
    console.warn(
      'The server-side token could not be revoked automatically. Revoke it manually on the server if needed. Continuing with local logout.',
    );
    return token;
  }

  const revokeOutcome = await revokeServerTokenIfPossible(connection, token ?? undefined);
  reportRevokeServerTokenOutcome(revokeOutcome, {
    continuingMessage: 'Continuing with local logout.',
    console,
  });
  return token;
}
