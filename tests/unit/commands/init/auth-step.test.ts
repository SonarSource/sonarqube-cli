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

import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import { InitGuide } from '@/commands/init/guide.ts';
import { resolveInitAuth } from '@/commands/init/steps/auth.ts';
import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { okAsync } from '@/core/result.ts';
import { UsersClient } from '@/core/server/users.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';

const AUTH = new ResolvedAuth({
  token: 't',
  serverUrl: 'https://sonarcloud.io',
  orgKey: 'lumen-labs',
  connectionType: 'cloud',
  source: 'state',
});

describe('resolveInitAuth guidance', () => {
  const login = () => spyOn(UsersClient.prototype, 'getCurrentUserDisplayName');

  afterEach(() => {
    login().mockRestore();
    spyOn(UsersClient.prototype, 'checkTokenValidity').mockRestore();
  });

  function setup(enabled: boolean) {
    const console = new FakeConsole();
    const ctx = new CommandInvocationContext(console);
    spyOn(ctx, 'resolveAuth').mockResolvedValue({
      isErr: () => false,
      value: AUTH,
    } as Awaited<ReturnType<typeof ctx.resolveAuth>>);
    spyOn(UsersClient.prototype, 'checkTokenValidity').mockReturnValue(okAsync('valid'));
    const lookup = login().mockReturnValue(okAsync('alex'));
    const guide = new InitGuide({ console, target: 'payments-api', enabled, agentsSetUp: false });
    return { console, ctx, guide, lookup };
  }

  it('names the signed-in user when the guide prints', async () => {
    const { console, ctx, guide, lookup } = setup(true);

    await resolveInitAuth(ctx, true, false, guide);

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(console.findCall('discreetSuccess', 'Signed in as alex (already)')).toBeDefined();
  });

  it('does not look the user up when the guide prints nothing', async () => {
    const { console, ctx, guide, lookup } = setup(false);

    await resolveInitAuth(ctx, false, false, guide);

    expect(lookup).not.toHaveBeenCalled();
    expect(console.calls.map(({ method }) => method)).not.toContain('discreetSuccess');
  });
});
