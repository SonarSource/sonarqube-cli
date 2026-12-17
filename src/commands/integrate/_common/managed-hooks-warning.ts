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

import {
  type ClaudeManagedHooksStatus,
  detectClaudeManagedHooks,
} from '@/core/host/environment/claude-managed-settings.ts';
import type { Console } from '@/core/ui/console.ts';

export function warnIfManagedHooksBlocked(
  console: Console,
  integrationId: string,
  detect = detectClaudeManagedHooks,
): void {
  if (integrationId !== 'claude-code') return;
  const status: ClaudeManagedHooksStatus = detect();
  if (!status.blocked) return;
  const key = status.blockingSetting;
  console.warn(
    `Your organization's Claude Code settings block the SonarQube hooks (${key}). The hooks are installed but will not run. Ask your admin to set ${key} to false. See https://docs.sonarsource.com/sonarqube-cli/integrations/claude-code`,
  );
}
