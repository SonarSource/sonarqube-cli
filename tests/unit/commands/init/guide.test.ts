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

import { describe, expect, it } from 'bun:test';

import { describeSetupTarget, InitGuide } from '@/commands/init/guide.ts';
import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';

const CLOUD = new ResolvedAuth({
  token: 't',
  serverUrl: 'https://sonarcloud.io',
  orgKey: 'lumen-labs',
  connectionType: 'cloud',
  source: 'state',
});
const SERVER = new ResolvedAuth({
  token: 't',
  serverUrl: 'https://sonarqube.acme.com',
  connectionType: 'on-premise',
  source: 'state',
});

function setup(overrides: Partial<ConstructorParameters<typeof InitGuide>[0]> = {}) {
  const console = new FakeConsole();
  const guide = new InitGuide({
    console,
    target: 'payments-api',
    enabled: true,
    agentsSetUp: false,
    ...overrides,
  });
  /** Everything printed, in order, as a user would read it. */
  const lines = () =>
    console.calls
      .filter(({ method }) => ['print', 'text', 'discreetSuccess'].includes(method))
      .map(({ method, args }) => (method === 'discreetSuccess' ? '✓ ' : '') + String(args[0]));
  return { guide, lines };
}

describe('describeSetupTarget', () => {
  it('names the folder when there is one or none', () => {
    expect(describeSetupTarget('/work/payments-api', [])).toBe('payments-api');
    expect(describeSetupTarget('/work/payments-api', [{ path: 'services/api' }])).toBe(
      'payments-api',
    );
  });

  it('names up to five folders and counts more', () => {
    const folders = ['a', 'b', 'c', 'd', 'e', 'f'].map((path) => ({ path }));
    expect(describeSetupTarget('/work/repo', folders.slice(0, 2))).toBe('a, b');
    expect(describeSetupTarget('/work/repo', folders.slice(0, 5))).toBe('a, b, c, d, e');
    expect(describeSetupTarget('/work/repo', folders)).toBe('6 folders');
  });
});

describe('InitGuide', () => {
  it('lists the five steps of a SonarQube Cloud run once the connection is chosen', () => {
    const { guide, lines } = setup();
    guide.connectionChosen('https://sonarcloud.io', true);
    expect(lines()).toEqual([
      'Setting up payments-api in 5 steps: sign in, organization, project, coding agents, analysis.',
    ]);
  });

  it('leaves the organization out on SonarQube Server', () => {
    const { guide, lines } = setup();
    guide.connectionChosen('https://sonarqube.acme.com', true);
    expect(lines()).toEqual([
      'Setting up payments-api in 4 steps: sign in, project, coding agents, analysis.',
    ]);
  });

  it('leaves coding agents out of the steps when an integration is installed', () => {
    const { guide, lines } = setup({ agentsSetUp: true });
    guide.connectionChosen('https://sonarcloud.io', true);
    expect(lines()).toEqual([
      'Setting up payments-api in 4 steps: sign in, organization, project, analysis. Coding agents are already set up.',
    ]);
  });

  it('echoes what the user answered under the Sign in and Organization headers', () => {
    const { guide, lines } = setup();
    guide.connectionChosen('https://sonarcloud.io', true);
    guide.signedIn(CLOUD, 'alex');
    expect(lines().slice(1)).toEqual([
      'Sign in',
      '✓ Where would you like to connect? SonarQube Cloud',
      '✓ Signed in as alex',
      'Organization',
      '✓ Organization: lumen-labs',
    ]);
  });

  it('echoes the server URL and no organization for SonarQube Server', () => {
    const { guide, lines } = setup();
    guide.connectionChosen('https://sonarqube.acme.com', true);
    guide.signedIn(SERVER, 'alex');
    expect(lines().slice(1)).toEqual([
      'Sign in',
      '✓ Where would you like to connect? SonarQube Server',
      '✓ Server URL: https://sonarqube.acme.com',
      '✓ Signed in as alex',
    ]);
  });

  it('does not echo a connect question the user was never asked', () => {
    const { guide, lines } = setup();
    guide.connectionChosen('https://sonarqube.acme.com', false);
    guide.signedIn(SERVER, 'alex');
    expect(lines().slice(1)).toEqual(['Sign in', '✓ Signed in as alex']);
  });

  it('names the finished steps and marks them (already) on a second run', () => {
    const { guide, lines } = setup();
    guide.signedInAlready(CLOUD, 'alex');
    expect(lines()).toEqual([
      'Setting up payments-api. Sign in and organization are already done.',
      'Sign in',
      '✓ Signed in as alex (already)',
      'Organization',
      '✓ Organization: lumen-labs (already)',
    ]);
  });

  it('names only sign in as done on SonarQube Server, and notes installed coding agents', () => {
    const { guide, lines } = setup({ agentsSetUp: true });
    guide.signedInAlready(SERVER, 'alex');
    expect(lines()).toEqual([
      'Setting up payments-api. Sign in is already done. Coding agents are already set up.',
      'Sign in',
      '✓ Signed in as alex (already)',
    ]);
  });

  it('does not claim the organization is done for a Cloud connection that has none', () => {
    const { guide, lines } = setup();
    guide.signedInAlready(new ResolvedAuth({ ...CLOUD, orgKey: undefined }), 'alex');
    expect(lines()).toEqual([
      'Setting up payments-api. Sign in is already done.',
      'Sign in',
      '✓ Signed in as alex (already)',
    ]);
  });

  it('still says signed in when the user lookup finds no name', () => {
    const { guide, lines } = setup();
    guide.signedIn(SERVER, null);
    expect(lines()).toContain('✓ Signed in');
  });

  it('prints the Project header', () => {
    const { guide, lines } = setup();
    guide.projectHeader();
    expect(lines()).toEqual(['Project']);
  });

  it('prints nothing when disabled', () => {
    const { guide, lines } = setup({ enabled: false });
    guide.connectionChosen('https://sonarcloud.io', true);
    guide.signedIn(CLOUD, 'alex');
    guide.signedInAlready(CLOUD, 'alex');
    guide.projectHeader();
    expect(lines()).toEqual([]);
  });
});
