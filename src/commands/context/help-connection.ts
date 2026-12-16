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

import logger from '@/core/observability/logger.ts';
import { discoverProjects } from '@/core/project-discovery/project-info.ts';
import { getActiveConnection, tryLoadState } from '@/core/state/state-manager.ts';
import type { Console } from '@/core/ui/console.ts';

export interface HelpConnection {
  organization?: string;
  serverUrl: string;
}

/**
 * Organization and server URL for `sonar context --help`, so CAG can list org-gated commands
 * from its on-disk cache. Never throws, prompts, touches the keychain or the network: it reads
 * only local project config, known mappings and the saved active connection.
 */
export async function resolveHelpConnection(
  cwd: string,
  console: Console,
): Promise<HelpConnection | undefined> {
  try {
    // `auth: null` skips the git-remote binding, which is a server round trip.
    const discovered = await discoverProjects(cwd, { auth: null, silent: true, console });
    const scoped = discovered.scope(cwd);
    if (scoped.length === 1 && scoped[0].serverUrl) {
      return { organization: scoped[0].organization, serverUrl: scoped[0].serverUrl };
    }
    const state = tryLoadState();
    const active = state ? getActiveConnection(state) : undefined;
    return active?.serverUrl
      ? { organization: active.orgKey, serverUrl: active.serverUrl }
      : undefined;
  } catch (error) {
    logger.debug(`Could not resolve the connection for help: ${(error as Error).message}`);
    return undefined;
  }
}
