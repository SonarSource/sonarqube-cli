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

export interface ManagedSettingState {
  state: 'on' | 'off' | 'not-found';
  source?: string;
}

export interface ManagedHooksPolicy {
  settings: Partial<Record<string, ManagedSettingState>>;
  blocked: boolean;
  blockingSetting?: string;
}

export interface ManagedHooksMetadata {
  agentName: string;
  documentationUrl: string;
  settings: ReadonlyArray<{ key: string; label: string; showWhenNotFound?: boolean }>;
}

export interface ManagedHooksCheck {
  detect: () => ManagedHooksPolicy;
  metadata: ManagedHooksMetadata;
}

export function managedHooksRemediation(
  policy: ManagedHooksPolicy,
  metadata: ManagedHooksMetadata,
): string | undefined {
  if (!policy.blocked || !policy.blockingSetting) return undefined;
  return `Ask your admin to set ${policy.blockingSetting} to false for ${metadata.agentName}. See ${metadata.documentationUrl}`;
}
