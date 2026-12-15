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

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { offerIntegrate, offerIntegrateStep } from '@/commands/init/steps/integrate.ts';
import { InitTelemetryRecorder } from '@/commands/init/telemetry/init-telemetry-recorder.ts';
import * as integrateBareModule from '@/commands/integrate/integrate-bare.ts';
import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { CancelledByUserError, CommandFailedError } from '@/core/commands/command-error.ts';
import { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { getDefaultState, type InstalledIntegrationFeature } from '@/core/state/state.ts';
import * as stateRepository from '@/core/state/state-repository.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';

const AUTH = new ResolvedAuth({
  token: 't',
  serverUrl: 'https://sonarcloud.io',
  orgKey: 'org',
  connectionType: 'cloud',
  source: 'state',
});

function setup(answer?: boolean | null) {
  const console = new FakeConsole();
  if (answer !== undefined) {
    console.queueResponse(answer);
  }
  return { console, ctx: new CommandInvocationContext(console) };
}

describe('offerIntegrate', () => {
  const integrateBare = () => spyOn(integrateBareModule, 'integrateBare');

  let state = getDefaultState('1.0.0');
  let readState: ReturnType<typeof spyOn<typeof stateRepository, 'tryLoadState'>>;
  beforeEach(() => {
    state = getDefaultState('1.0.0');
    readState = spyOn(stateRepository, 'tryLoadState').mockImplementation(() => state);
  });
  afterEach(() => {
    integrateBare().mockRestore();
    readState.mockRestore();
  });

  function record(
    integrationId: string,
    scope: 'project' | 'global' = 'global',
    targetRoot = process.cwd(),
  ) {
    const version = {
      installedByCliVersion: '1.0.0',
      installedAt: '2026-01-01',
      updatedByCliVersion: '1.0.0',
      updatedAt: '2026-01-01',
    };
    const feature: InstalledIntegrationFeature = {
      ...version,
      featureId: 'feature',
      scope,
      targetRoot,
      dependencies: [],
      resources: [],
      operations: [],
    };
    state.integrations.installed.push({
      ...version,
      id: integrationId,
      integrationId,
      features: [feature],
    });
  }

  it('asks with a default of yes and runs integrate with the established auth', async () => {
    const { console, ctx } = setup();
    const run = integrateBare().mockResolvedValue(undefined);

    await offerIntegrate(ctx, AUTH);

    expect(console.findCall('confirmPrompt', 'sonar integrate')?.args[1]).toBe(true);
    expect(run.mock.calls[0]?.[0].auth).toBe(AUTH);
    expect(run.mock.calls[0]?.[1]).toEqual({ agentsOnly: true });
  });

  it('does not run integrate and prints nothing more when declined', async () => {
    const { console, ctx } = setup(false);
    const run = integrateBare().mockResolvedValue(undefined);

    await offerIntegrate(ctx, AUTH);

    expect(run).not.toHaveBeenCalled();
    expect(console.findCall('print', 'sonar integrate')).toBeUndefined();
  });

  it('retains the retry guidance after a normal return with no installed agent features', async () => {
    const { console, ctx } = setup(true);
    integrateBare().mockResolvedValue(undefined);
    expect(await offerIntegrate(ctx, AUTH)).toBe('failed');
    expect(console.findCall('warn', 'No coding-agent setup was recorded')).toBeDefined();
  });

  it('confirms a newly recorded agent installation', async () => {
    const { ctx } = setup(true);
    integrateBare().mockImplementation(() => {
      record('claude-code');
      return Promise.resolve();
    });
    expect(await offerIntegrate(ctx, AUTH)).toBe('success');
  });

  it('does not classify Git-only integration as coding-agent setup', async () => {
    const { ctx } = setup();
    record('git');
    expect(await offerIntegrateStep(ctx, AUTH, false, new InitTelemetryRecorder())).toBe('skipped');
  });

  it('offers setup when only Git is integrated', async () => {
    const { ctx, console } = setup(false);
    record('git');
    expect(await offerIntegrateStep(ctx, AUTH, true, new InitTelemetryRecorder())).toBe('declined');
    expect(console.findCall('confirmPrompt', 'coding agents')).toBeDefined();
  });

  it('recognizes global agents but excludes another project scope', async () => {
    const { ctx } = setup();
    record('claude-code', 'project', '/different-project');
    expect(await offerIntegrateStep(ctx, AUTH, false, new InitTelemetryRecorder())).toBe('skipped');
    record('codex');
    expect(await offerIntegrateStep(ctx, AUTH, false, new InitTelemetryRecorder())).toBe(
      'already_done',
    );
  });

  it('offers nothing without a session, but still reports agents that are already set up', async () => {
    const { ctx, console } = setup();
    expect(await offerIntegrateStep(ctx, undefined, true, new InitTelemetryRecorder())).toBe(
      'skipped',
    );
    record('codex');
    expect(await offerIntegrateStep(ctx, undefined, true, new InitTelemetryRecorder())).toBe(
      'already_done',
    );
    expect(console.findCall('confirmPrompt', 'coding agents')).toBeUndefined();
  });

  it('treats Ctrl+C at the optional offer as a decline', async () => {
    const { ctx } = setup(null);

    expect(await offerIntegrate(ctx, AUTH)).toBe('declined');
  });

  it('treats Ctrl+C in the tool menu as a decline', async () => {
    const { console, ctx } = setup(true);
    integrateBare().mockRejectedValue(new CancelledByUserError('No integration selected'));

    expect(await offerIntegrate(ctx, AUTH)).toBe('declined');
    expect(console.findCall('warn', 'coding agents')).toBeUndefined();
  });

  it('warns with the manual hint when integrate fails, without throwing', async () => {
    const { console, ctx } = setup(true);

    integrateBare().mockRejectedValue(new CommandFailedError('No integration selected'));

    await offerIntegrate(ctx, AUTH);

    const warning = console.findCall('warn', 'No integration selected');
    expect(String(warning?.args[0])).toContain("Run 'sonar integrate' to try again.");
  });
});
