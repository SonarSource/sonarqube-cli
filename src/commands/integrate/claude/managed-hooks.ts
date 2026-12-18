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

import { detectClaudeManagedHooks } from '@/core/host/environment/claude-managed-settings.ts';
import type { ManagedHooksCheck } from '@/core/host/environment/managed-hooks.ts';

export const CLAUDE_MANAGED_HOOKS: ManagedHooksCheck = {
  detect: detectClaudeManagedHooks,
  metadata: {
    agentName: 'Claude Code',
    documentationUrl: 'https://docs.sonarsource.com/sonarqube-cli/integrations/claude-code',
    settings: [
      { key: 'allowManagedHooksOnly', label: 'Managed hooks only', showWhenNotFound: true },
      { key: 'disableAllHooks', label: 'All hooks disabled' },
    ],
  },
};
