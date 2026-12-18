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
import {
  managedHooksRecommendations,
  managedHooksStatus,
  renderManagedHooks,
} from '@/commands/system/status-managed-hooks.ts';
import type {
  ManagedHooksMetadata,
  ManagedHooksPolicy,
} from '@/core/host/environment/managed-hooks.ts';

import { FakeConsole } from '../../../../_common/fake-console.ts';

const metadata: ManagedHooksMetadata = {
  agentName: 'Example Agent',
  documentationUrl: 'https://example.com/managed-hooks',
  settings: [
    { key: 'managedOnly', label: 'Managed hooks only', showWhenNotFound: true },
    { key: 'disableHooks', label: 'All hooks disabled' },
  ],
};

it.each(['managedOnly', 'disableHooks'])('uses supplied metadata to warn once for %s', (key) => {
  const policy: ManagedHooksPolicy = {
    settings: { [key]: { state: 'on', source: '/policy/settings' } },
    blocked: true,
    blockingSetting: key,
  };
  const console = new FakeConsole();
  warnIfManagedHooksBlocked(console, { metadata, detect: () => policy });
  const warnings = console.calls.filter((c) => c.method === 'warn');
  expect(warnings).toHaveLength(1);
  expect(warnings[0]?.args[0]).toContain('Example Agent');
  expect(warnings[0]?.args[0]).toContain(`${key} to false`);
  expect(warnings[0]?.args[0]).toContain(metadata.documentationUrl);
  const status = managedHooksStatus(true, policy, metadata);
  expect(status.config).toBe('blocked');
  expect(managedHooksRecommendations([status, status])).toEqual([
    `Ask your admin to set ${key} to false for Example Agent. See ${metadata.documentationUrl}`,
  ]);
  renderManagedHooks({ policy, metadata }, console);
  expect(
    console.calls
      .filter((c) => c.method === 'text')
      .map((c) => c.args[0])
      .join(' '),
  ).not.toContain('BLOCKED');
});

it.each(['off', 'not-found'] as const)(
  'renders %s from supplied state and does not warn',
  (state) => {
    const policy: ManagedHooksPolicy = {
      settings: { managedOnly: { state }, disableHooks: { state: 'not-found' } },
      blocked: false,
    };
    const console = new FakeConsole();
    warnIfManagedHooksBlocked(console, { metadata, detect: () => policy });
    expect(console.calls).toEqual([]);
    renderManagedHooks({ policy, metadata }, console);
    expect(console.calls.map((c) => c.args[0])).toEqual([
      `    • Managed hooks only: ${state.replace('-', ' ')}`,
    ]);
  },
);

it('keeps absent hooks not configured even when policy blocks them', () => {
  const policy: ManagedHooksPolicy = {
    settings: { managedOnly: { state: 'on' } },
    blocked: true,
    blockingSetting: 'managedOnly',
  };
  const status = managedHooksStatus(false, policy, metadata);
  expect(status.config).toBe('not_configured');
  expect(managedHooksRecommendations([status])).toEqual([]);
});

it('does nothing when the agent has no managed hooks check', () => {
  const console = new FakeConsole();
  warnIfManagedHooksBlocked(console);
  expect(console.calls).toEqual([]);
});
