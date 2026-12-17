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
  type ManagedHooksMetadata,
  type ManagedHooksPolicy,
  managedHooksRemediation,
} from '@/core/host/environment/managed-hooks.ts';
import type { Console } from '@/core/ui/console.ts';

export interface HooksStatus {
  config: 'configured' | 'invalid' | 'not_configured' | 'blocked';
  managedHooks?: { policy: ManagedHooksPolicy; metadata: ManagedHooksMetadata };
}

export function managedHooksStatus(
  installed: boolean,
  policy: ManagedHooksPolicy,
  metadata: ManagedHooksMetadata,
): HooksStatus {
  const config = policy.blocked ? 'blocked' : 'configured';
  return { config: installed ? config : 'not_configured', managedHooks: { policy, metadata } };
}

export function renderManagedHooks(
  { policy, metadata }: NonNullable<HooksStatus['managedHooks']>,
  console: Console,
): void {
  for (const { key, label, showWhenNotFound } of metadata.settings) {
    const setting = policy.settings[key];
    if (setting && (setting.state !== 'not-found' || showWhenNotFound)) {
      console.text(`    • ${label}: ${setting.state.replace('-', ' ')}`);
    }
  }
}

export function managedHooksRecommendations(statuses: Array<HooksStatus | undefined>): string[] {
  const recommendations = statuses.map((status) => {
    if (status?.config !== 'blocked' || !status.managedHooks) return undefined;
    return managedHooksRemediation(status.managedHooks.policy, status.managedHooks.metadata);
  });
  return [...new Set(recommendations.filter((recommendation) => recommendation !== undefined))];
}
