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

import { SHARED_PROJECT_CONFIG_FILE_NAME } from '@/core/config-constants.ts';
import { getActiveConnection, tryLoadState } from '@/core/state/state-manager.ts';

export const INIT_DESCRIPTION = `Connect this repo to SonarQube projects.

Signs you in, picks your organization, and links an existing SonarQube project or creates one bound to your repository.
Safe to run again: it picks up from what's already set up.`;

const CLOUD_BLOCK = `What it does
  Your machine       Saves your sign-in
  SonarQube Cloud    Creates an organization (Free plan) if you
                     have none, creates or links a project,
                     binds it to your repository
  This folder        Writes ${SHARED_PROJECT_CONFIG_FILE_NAME}`;

const SERVER_BLOCK = `What it does
  Your machine       Saves your sign-in
  SonarQube Server   Creates or links a project
  This folder        Writes ${SHARED_PROJECT_CONFIG_FILE_NAME}`;

const EXAMPLES = `Examples
  sonar init                         Set up this folder, step by step
  sonar init --dry-run               Preview what would change
  sonar init --link                  Use the project found for this repo
  sonar init --bind                  Link or create this repo's project
  sonar init services/api services/web
                                     One project per folder
  sonar init services/api=acme_api   Use an existing project for a folder
  sonar init --non-interactive       For scripts and coding agents`;

/**
 * Help is printed before sign-in, so only a saved connection can say which product init will touch.
 * A connection that comes from environment variables or a project file is not read here.
 */
function activeConnectionIsServer(): boolean {
  const state = tryLoadState();
  const connection = state ? getActiveConnection(state) : undefined;
  return connection?.type === 'on-premise';
}

/** The blocks that follow the options in `sonar init --help`. */
export function initExtraHelp(): string {
  return `\n${activeConnectionIsServer() ? SERVER_BLOCK : CLOUD_BLOCK}\n\n${EXAMPLES}\n`;
}
