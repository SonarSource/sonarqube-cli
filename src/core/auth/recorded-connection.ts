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

import { normalizeServerUrl } from '../host/keychain.ts';
import { isSonarQubeCloud, type ResolvedAuth } from './auth-resolver.ts';

export function authMatchesRecordedServer(auth: ResolvedAuth, serverUrl: string): boolean {
  return normalizeServerUrl(auth.serverUrl) === normalizeServerUrl(serverUrl);
}

/** The connection a project's configuration names. */
export interface RecordedConnection {
  serverUrl: string;
  organization?: string;
}

/** Stricter than `authMatchesRecordedServer`: on Cloud the organization must match too, since uploads go to one organization. */
export function authMatchesRecordedConnection(
  auth: ResolvedAuth,
  recorded: RecordedConnection,
): boolean {
  if (!authMatchesRecordedServer(auth, recorded.serverUrl)) return false;
  return !isSonarQubeCloud(auth.serverUrl) || recorded.organization === auth.orgKey;
}
