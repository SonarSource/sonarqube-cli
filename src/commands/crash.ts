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

// Fails on purpose, so tests can check what reaches Sentry.

import { readFileSync } from 'node:fs';

import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { ProjectsClient } from '@/core/server/projects.ts';

export const CRASH_KINDS = ['command', 'file', 'timer', 'rejection'] as const;
export type CrashKind = (typeof CRASH_KINDS)[number];

export async function crash(ctx: CommandInvocationContext, kind: CrashKind): Promise<void> {
  // Sentry attaches earlier requests to a report, so tests need one to check how it is scrubbed.
  const connection = await ctx.resolveConnection();
  if (connection) {
    await new ProjectsClient(connection.httpClient).searchProjects({
      ps: 1,
      p: 1,
      organization: connection.auth.orgKey,
    });
  }

  const bug = new TypeError('deliberate crash');
  switch (kind) {
    case 'command':
      throw bug;
    case 'file':
      readFileSync('private-project/missing-file');
      break;
    case 'timer':
      setTimeout(() => {
        throw bug;
      }, 0);
      break;
    case 'rejection':
      void Promise.reject(bug);
      break;
  }
}
