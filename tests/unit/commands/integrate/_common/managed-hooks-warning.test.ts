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

import { expect, it } from 'bun:test';

import { warnIfManagedHooksBlocked } from '@/commands/integrate/_common/managed-hooks-warning.ts';
import { renderManagedHooks } from '@/commands/system/status-managed-hooks.ts';
import type { ClaudeManagedHooksStatus } from '@/core/host/environment/claude-managed-settings.ts';

import { FakeConsole } from '../../../../_common/fake-console.ts';

it.each(['allowManagedHooksOnly', 'disableAllHooks'] as const)(
  'warns once for %s and renders blocked hooks',
  (key) => {
    const status: ClaudeManagedHooksStatus = {
      managedHooksOnly: { state: key === 'allowManagedHooksOnly' ? 'on' : 'not-found' },
      disableAllHooks: { state: key === 'disableAllHooks' ? 'on' : 'not-found' },
      blocked: true,
      blockingSetting: key,
    };
    const console = new FakeConsole();
    warnIfManagedHooksBlocked(console, 'claude-code', () => status);
    const warnings = console.calls.filter((c) => c.method === 'warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.args[0]).toContain(`${key} to false`);
    expect(warnings[0]?.args[0]).toContain(
      'https://docs.sonarsource.com/sonarqube-cli/integrations/claude-code',
    );
    renderManagedHooks(status, console);
    expect(console.calls.some((c) => String(c.args[0]).includes(`Hooks: BLOCKED (${key})`))).toBe(
      true,
    );
  },
);

it.each(['off', 'not-found'] as const)('does not warn for %s', (state) => {
  const console = new FakeConsole();
  warnIfManagedHooksBlocked(console, 'claude-code', () => ({
    managedHooksOnly: { state },
    disableAllHooks: { state: 'not-found' },
    blocked: false,
  }));
  expect(console.calls).toEqual([]);
});

it('does not inspect Claude policy for other agents', () => {
  const console = new FakeConsole();
  warnIfManagedHooksBlocked(console, 'codex', () => {
    throw new Error('must not inspect');
  });
  expect(console.calls).toEqual([]);
});
