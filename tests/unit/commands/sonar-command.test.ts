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

// Unit tests for SonarCommand

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { createCliRuntime } from '@/core/commands/cli-runtime.ts';
import { CommandFailedError, InvalidOptionError } from '@/core/commands/command-error.ts';
import {
  CommandAuthenticatedInvocationContext,
  CommandInvocationContext,
  TelemetryFact,
} from '@/core/commands/invocation-context.ts';
import { getCustomRootHelp } from '@/core/commands/root-help.ts';
import {
  ALPHA_ENV_VAR,
  SonarCommand,
  type SonarCommandOptions,
  SonarOption,
  Stage,
} from '@/core/commands/sonar-command.ts';
import { errAsync, okAsync } from '@/core/result.ts';
import { RateLimitError, ServiceUnavailableError } from '@/core/server/errors.ts';
import { getDefaultState } from '@/core/state/state.ts';
import * as stateManager from '@/core/state/state-manager.ts';

import { version as VERSION } from '../../../package.json';
import { FakeConsole } from '../../_common/fake-console.ts';
import { mockAuthResolver } from '../../_common/mock-auth-resolver.ts';

const FAKE_AUTH = new ResolvedAuth({
  token: 'fake-token',
  serverUrl: 'https://sonar.example.com',
  connectionType: 'on-premise',
  source: 'state' as const,
});

let ui = new FakeConsole();

function sonarCommand(
  nameOrOptions?: string | Omit<SonarCommandOptions, 'console'>,
  maybeOptions: Omit<SonarCommandOptions, 'console'> = {},
): SonarCommand {
  const hasName = typeof nameOrOptions === 'string';
  const name = hasName ? nameOrOptions : undefined;
  const options = (hasName ? maybeOptions : nameOrOptions) ?? {};
  const withConsole: SonarCommandOptions = { ...options, console: ui };
  return name === undefined ? new SonarCommand(withConsole) : new SonarCommand(name, withConsole);
}

describe('SonarCommand', () => {
  let resolveAuthSpy: ReturnType<typeof spyOn>;
  let originalAlphaEnv: string | undefined;
  let loadStateSpy: ReturnType<typeof spyOn>;
  let updateStateSpy: ReturnType<typeof spyOn>;
  let originalExitCode: number | string | null | undefined;

  beforeEach(() => {
    ui = new FakeConsole();
    originalAlphaEnv = process.env[ALPHA_ENV_VAR];
    delete process.env[ALPHA_ENV_VAR];
    originalExitCode = process.exitCode;
    process.exitCode = 0;
  });

  afterEach(() => {
    process.exitCode = originalExitCode ?? 0;
    resolveAuthSpy?.mockRestore();
    loadStateSpy?.mockRestore();
    updateStateSpy?.mockRestore();
    if (originalAlphaEnv === undefined) {
      delete process.env[ALPHA_ENV_VAR];
    } else {
      process.env[ALPHA_ENV_VAR] = originalAlphaEnv;
    }
  });

  // ─── constructor ─────────────────────────────────────────────────────────

  describe('constructor', () => {
    it('requires a console', () => {
      expect(
        () =>
          // @ts-expect-error console is intentionally omitted to test the runtime guard
          new SonarCommand({
            runtime: createCliRuntime(),
          }),
      ).toThrow('SonarCommand requires a console');
    });

    it('passes the injected console to action handlers', async () => {
      const cmd = sonarCommand();
      let seen: FakeConsole | undefined;
      cmd.anonymousAction((ctx) => {
        seen = ctx.console as FakeConsole;
      });
      await cmd.parseAsync([], { from: 'user' });
      expect(seen).toBe(ui);
    });
  });

  describe('createCliRuntime()', () => {
    it('returns a runtime with resolvers and private beta disabled by default', () => {
      const runtime = createCliRuntime();
      expect(runtime.isPrivateBetaEnabled('cli.beta.demo')).toBe(false);
      expect(runtime.authResolver).toBeDefined();
      expect(runtime.flagsResolver).toBeDefined();
      expect(runtime.privateBetaFlags).toBeDefined();
    });
  });

  // ─── action() ────────────────────────────────────────────────────────────

  describe('action()', () => {
    it('throws to enforce use of anonymousAction() or authenticatedAction()', () => {
      const cmd = sonarCommand();
      expect(() => cmd.action(() => {})).toThrow(
        'action() should not be called direclty, use anonymousAction() or authenticatedAction() instead',
      );
    });
  });

  // ─── addCommand() ────────────────────────────────────────────────────────

  describe('addCommand()', () => {
    it('throws to enforce use of .command() instead', () => {
      const cmd = sonarCommand();
      const sub = sonarCommand('sub');
      expect(() => cmd.addCommand(sub)).toThrow(
        'addCommand() is disallowed; use .command() instead',
      );
    });
  });

  // ─── runCommand() ─────────────────────────────────────────────────────────

  describe('runCommand()', () => {
    it('executes the given function', async () => {
      const cmd = sonarCommand();
      let called = false;
      await cmd.runCommand(() => {
        called = true;
        return Promise.resolve();
      });
      expect(called).toBe(true);
    });

    it('sets process.exitCode to 1 on generic error', async () => {
      const cmd = sonarCommand();
      await cmd.runCommand(() => {
        throw new Error('boom');
      });
      expect(process.exitCode).toBe(1);
    });

    it('sets process.exitCode to 2 on InvalidOptionError', async () => {
      const cmd = sonarCommand();
      await cmd.runCommand(() => {
        throw new InvalidOptionError('bad flag');
      });
      expect(process.exitCode).toBe(2);
    });

    it('uses the exit code from CommandFailedError', async () => {
      const cmd = sonarCommand();
      await cmd.runCommand(() => {
        throw new CommandFailedError('fail', { exitCode: 42 });
      });
      expect(process.exitCode).toBe(42);
    });

    it('outputs the error message to the UI', async () => {
      const cmd = sonarCommand();
      await cmd.runCommand(() => {
        throw new Error('something went wrong');
      });
      const errCall = ui.calls.find((c) => c.method === 'error');
      expect(errCall?.args[0]).toBe('something went wrong');
    });

    it('outputs the remediation hint when the CLI error provides one', async () => {
      const cmd = sonarCommand();
      await cmd.runCommand(() => {
        throw new CommandFailedError('Authentication check failed', {
          remediationHint: "Run 'sonar auth login' to reauthenticate.",
        });
      });

      const hintCall = ui.calls.find((c) => c.method === 'print');
      expect(hintCall?.args[0]).toBe("  → Run 'sonar auth login' to reauthenticate.");
    });

    it('derives remediation hint from RateLimitError cause when no explicit hint is given', async () => {
      const cmd = sonarCommand();
      await cmd.runCommand(() => {
        throw new CommandFailedError('API call failed', { cause: new RateLimitError() });
      });

      const hintCall = ui.calls.find((c) => c.method === 'print');
      expect(hintCall?.args[0]).toBe('  → Wait a moment and try again.');
    });

    it('derives remediation hint from ServiceUnavailableError cause when no explicit hint is given', async () => {
      const cmd = sonarCommand();
      await cmd.runCommand(() => {
        throw new CommandFailedError('API call failed', {
          cause: new ServiceUnavailableError(),
        });
      });

      const hintCall = ui.calls.find((c) => c.method === 'print');
      expect(hintCall?.args[0]).toBe('  → Check your network connection and try again later.');
    });

    it('cause-derived hint takes precedence over generic remediationHint', async () => {
      const cmd = sonarCommand();
      await cmd.runCommand(() => {
        throw new CommandFailedError('API call failed', {
          cause: new RateLimitError(),
          remediationHint: 'Custom hint.',
        });
      });

      const hintCall = ui.calls.find((c) => c.method === 'print');
      expect(hintCall?.args[0]).toBe('  → Wait a moment and try again.');
    });
  });

  // ─── stage(Stage.Stable) ──────────────────────────────────────────────────

  describe('stage(Stage.Stable)', () => {
    it('uses Stable as the default stage', () => {
      const command = sonarCommand('stable');

      expect(command.lifecycle).toEqual({ stage: 'stable' });
    });

    it('allows Stable to be declared explicitly', () => {
      const command = sonarCommand('stable').description('Stable command').stage(Stage.Stable);

      expect(command.lifecycle).toEqual({ stage: 'stable' });
      expect(command.helpInformation()).not.toContain('[ALPHA]');
      expect(command.helpInformation()).not.toContain('[BETA]');
      expect(command.helpInformation()).not.toContain('[DEPRECATED]');
    });

    it('uses the last stage assigned after Stable was declared explicitly', () => {
      const command = sonarCommand('stable').stage(Stage.Stable).stage(Stage.Beta());

      expect(command.lifecycle).toEqual({ stage: 'beta' });
    });
  });

  // ─── stage(Stage.Alpha) ───────────────────────────────────────────────────

  describe('stage(Stage.Alpha)', () => {
    it('marks the command as alpha', () => {
      const cmd = sonarCommand('experimental');

      expect(cmd.lifecycle.stage).toBe('stable');
      expect(cmd.stage(Stage.Alpha).lifecycle.stage).toBe('alpha');
    });

    it('uses Alpha when it is assigned after Beta', () => {
      const command = sonarCommand('experimental').stage(Stage.Beta()).stage(Stage.Alpha);

      expect(command.lifecycle).toEqual({ stage: 'alpha' });
    });

    it('unregisters the command when SONARQUBE_CLI_ALPHA is not set', () => {
      const root = sonarCommand('sonar');
      root.command('experimental').description('Experimental command').stage(Stage.Alpha);

      expect(root.commands.map((command) => command.name())).not.toContain('experimental');
      expect(root.helpInformation()).not.toContain('Experimental command');
    });

    it.each(['false', '0', '', 'yes', 'TRUE'])(
      'unregisters the command when SONARQUBE_CLI_ALPHA is set to %s',
      (value) => {
        process.env[ALPHA_ENV_VAR] = value;
        const root = sonarCommand('sonar');
        root.command('experimental').description('Experimental command').stage(Stage.Alpha);

        expect(root.commands.map((command) => command.name())).not.toContain('experimental');
        expect(root.helpInformation()).not.toContain('Experimental command');
      },
    );

    it('does not execute an unregistered alpha command', async () => {
      const rootHandler = mock((_ctx: CommandInvocationContext, _command?: string) => {});
      const alphaHandler = mock((_ctx: CommandInvocationContext) => {});
      const root = sonarCommand('sonar').argument('[command]').anonymousAction(rootHandler);
      root.command('experimental').stage(Stage.Alpha).anonymousAction(alphaHandler);

      await root.parseAsync(['experimental'], { from: 'user' });

      expect(rootHandler.mock.calls[0]?.[1]).toBe('experimental');
      expect(alphaHandler).not.toHaveBeenCalled();
    });

    it.each(['true', '1'])(
      'registers the command and tags help when SONARQUBE_CLI_ALPHA is set to %s',
      (value) => {
        process.env[ALPHA_ENV_VAR] = value;
        const root = sonarCommand('sonar');
        const alphaCommand = root
          .command('experimental')
          .description('Experimental command')
          .stage(Stage.Alpha);

        expect(root.commands.map((command) => command.name())).toContain('experimental');
        expect(root.helpInformation()).toContain('Experimental command [ALPHA]');
        expect(alphaCommand.helpInformation()).toContain('Experimental command [ALPHA]');
      },
    );

    it('tags an explicit command summary', () => {
      process.env[ALPHA_ENV_VAR] = '1';
      const root = sonarCommand('sonar');
      root
        .command('experimental')
        .description('Long experimental description')
        .summary('Experimental summary')
        .stage(Stage.Alpha);

      expect(root.helpInformation()).toContain('Experimental summary [ALPHA]');
    });

    it('groups alpha commands together after all stable root-help categories', () => {
      process.env[ALPHA_ENV_VAR] = '1';
      const root = sonarCommand('sonar');
      root
        .command('stable-core')
        .description('Stable core command')
        .rootHelp({ category: 'verify' });
      root
        .command('alpha-core')
        .description('Alpha core command')
        .rootHelp({ category: 'verify' })
        .stage(Stage.Alpha);
      root
        .command('stable-management')
        .description('Stable management command')
        .rootHelp({ category: 'cli' });
      root
        .command('alpha-data')
        .description('Alpha data command')
        .rootHelp({ category: 'verify' })
        .stage(Stage.Alpha);

      const help = getCustomRootHelp(root, root.createHelp());
      const stableCoreIndex = help.indexOf('Stable core command');
      const stableManagementIndex = help.indexOf('Stable management command');
      const alphaCoreIndex = help.indexOf('[ALPHA] Alpha core command');
      const alphaDataIndex = help.indexOf('[ALPHA] Alpha data command');

      expect(stableCoreIndex).toBeGreaterThan(-1);
      expect(stableManagementIndex).toBeGreaterThan(stableCoreIndex);
      expect(alphaCoreIndex).toBeGreaterThan(stableManagementIndex);
      expect(alphaDataIndex).toBeGreaterThan(alphaCoreIndex);
      expect(help.slice(stableManagementIndex, alphaCoreIndex)).toContain('\n\n');
    });

    it('tags alpha subcommands in an expanded root-help label', () => {
      process.env[ALPHA_ENV_VAR] = '1';
      const root = sonarCommand('sonar');
      const system = root
        .command('system')
        .description('System commands')
        .rootHelp({ category: 'cli' });
      system.command('status').description('Stable status command');
      system.command('alpha-example').description('Nested alpha command').stage(Stage.Alpha);
      system.command('reset').description('Stable reset command');

      const help = getCustomRootHelp(root, root.createHelp());

      expect(help).toContain('system <command>');
      expect(help).toContain('status, reset, alpha-example');
    });

    it('lists alpha subcommands in a separate group at the bottom of their parent help', () => {
      process.env[ALPHA_ENV_VAR] = '1';
      const parent = sonarCommand('parent');
      parent.command('alpha-one').description('First alpha command').stage(Stage.Alpha);
      parent.command('stable-one').description('First stable command');
      parent.command('alpha-two').description('Second alpha command').stage(Stage.Alpha);
      parent.command('stable-two').description('Second stable command');

      expect(parent.helpInformation()).toBe(
        [
          'Usage: parent [options] [command]',
          '',
          'Options:',
          '  -h, --help      display help for command',
          '',
          'Commands:',
          '  stable-one      First stable command',
          '  stable-two      Second stable command',
          '  help [command]  display help for command',
          '',
          '  alpha-one       First alpha command [ALPHA]',
          '  alpha-two       Second alpha command [ALPHA]',
          '',
        ].join('\n'),
      );
    });

    it('warns on stderr before invoking the command handler', async () => {
      process.env[ALPHA_ENV_VAR] = '1';
      const handler = mock(() => {});
      const root = sonarCommand('sonar');
      root.command('experimental').stage(Stage.Alpha).anonymousAction(handler);

      await root.parseAsync(['experimental'], { from: 'user' });

      expect(handler).toHaveBeenCalledTimes(1);
      const warning = ui.calls.find((call) => call.method === 'info');
      expect(warning?.args[0]).toBe(
        "'sonar experimental' is in alpha; may change or be removed without notice.",
      );
    });
  });

  // ─── requiresAuth ─────────────────────────────────────────────────────────

  describe('root help layout', () => {
    it('computes a shared command and option column after a rename', () => {
      const root = sonarCommand('sonar');
      const command = root.command('short').description('Command summary');
      root.option('--switch', 'Option summary');
      const render = () => getCustomRootHelp(root, root.createHelp());
      const initial = render();
      command.name('a-longer-command');
      const renamed = render();
      const column = (help: string, summary: string) =>
        help
          .split('\n')
          .find((line) => line.includes(summary))
          ?.indexOf(summary);
      expect(column(initial, 'Command summary')).toBe(column(initial, 'Option summary'));
      expect(column(renamed, 'Command summary')).toBe(column(renamed, 'Option summary'));
      expect(column(renamed, 'Command summary')).toBeGreaterThan(
        column(initial, 'Command summary')!,
      );
    });

    it('derives required argument names, aliases, single-child paths and badges from metadata', () => {
      const root = sonarCommand('sonar');
      root
        .command('upload')
        .alias('up')
        .argument('<projectKey>')
        .argument('[optional]')
        .description('Upload project');
      const group = root.command('allowlist').description('Manage safe values');
      const child = group.command('secrets');
      for (const name of ['show', 'add', 'remove', 'clear']) child.command(name);
      root
        .command('preview')
        .description('Preview analysis')
        .stage(Stage.Beta())
        .rootHelp({ requiresVortex: true });
      const help = getCustomRootHelp(root, root.createHelp());
      expect(help).toContain('upload|up <project-key>');
      expect(help).not.toContain('[optional]');
      expect(help).toContain('allowlist secrets <command>');
      expect(help).toContain('      show, add, remove, clear');
      expect(help).toContain('[BETA] Preview analysis [Vortex]');
      expect(help).not.toContain('allowlist <secrets>');
    });

    it('sorts sections by category and rows by the help layout instead of registration order', () => {
      const root = sonarCommand('sonar');
      root.command('context').description('Guide summary').rootHelp({ category: 'guide' });
      root.command('import').description('Later summary').rootHelp({ category: 'setup' });
      root.command('auth').description('First summary').rootHelp({ category: 'setup' });
      const help = getCustomRootHelp(root, root.createHelp());
      expect(help.indexOf('First summary')).toBeLessThan(help.indexOf('Later summary'));
      expect(help.indexOf('Later summary')).toBeLessThan(help.indexOf('Guide summary'));
    });

    it('keeps unlisted commands after curated entries in registration order', () => {
      const root = sonarCommand('sonar');
      root.command('extra-one').description('First extra').rootHelp({ category: 'setup' });
      root.command('extra-two').description('Second extra').rootHelp({ category: 'setup' });
      root.command('integrate').description('Curated entry').rootHelp({ category: 'setup' });
      const help = getCustomRootHelp(root, root.createHelp());
      expect(help.indexOf('Curated entry')).toBeLessThan(help.indexOf('First extra'));
      expect(help.indexOf('First extra')).toBeLessThan(help.indexOf('Second extra'));
    });

    it('renders commands in the data category in root help', () => {
      const root = sonarCommand('sonar');
      root.command('badge').description('Print status badges').rootHelp({ category: 'data' });
      root.command('remediate').description('Fix issues').rootHelp({ category: 'solve' });
      const help = getCustomRootHelp(root, root.createHelp());
      expect(help.indexOf('DATA')).toBeLessThan(help.indexOf('Print status badges'));
      expect(help.indexOf('Print status badges')).toBeLessThan(help.indexOf('SOLVE'));
    });
  });

  describe('requiresAuth', () => {
    it('is false by default', () => {
      expect(sonarCommand().requiresAuth).toBe(false);
    });

    it('is false after anonymousAction()', () => {
      const cmd = sonarCommand();
      cmd.anonymousAction((_ctx) => {});
      expect(cmd.requiresAuth).toBe(false);
    });

    it('is true after authenticatedAction()', () => {
      const cmd = sonarCommand();
      cmd.authenticatedAction(() => Promise.resolve());
      expect(cmd.requiresAuth).toBe(true);
    });
  });

  // ─── stage(Stage.Beta()) ────────────────────────────────────────────────────

  describe('stage(Stage.Beta())', () => {
    it('marks the command as Beta and keeps it visible', () => {
      const parent = sonarCommand('sonar');
      const betaCommand = parent
        .command('preview')
        .description('Run the preview')
        .stage(Stage.Beta());

      expect(betaCommand.lifecycle.stage).toBe('beta');
      expect(parent.createHelp().visibleCommands(parent)).toContain(betaCommand);
    });

    it('uses Beta when it is assigned after a disabled Alpha stage', () => {
      const parent = sonarCommand('sonar');
      const command = parent.command('preview').description('Preview command');
      command.stage(Stage.Alpha);

      expect(parent.commands).not.toContain(command);

      command.stage(Stage.Beta());

      expect(command.lifecycle).toEqual({ stage: 'beta' });
      expect(parent.commands).toContain(command);
      expect(parent.helpInformation()).toContain('Preview command [BETA]');
      expect(parent.helpInformation()).not.toContain('[ALPHA]');
    });

    it('leaves commands Stable by default', () => {
      expect(sonarCommand('stable').lifecycle.stage).toBe('stable');
    });

    it('adds the Beta tag to command help', () => {
      const command = sonarCommand('preview').description('Run the preview').stage(Stage.Beta());

      expect(command.helpInformation()).toContain('Run the preview [BETA]');
    });

    it('adds the Beta tag to a parent command subcommand list', () => {
      const parent = sonarCommand('sonar');
      parent.command('preview').description('Run the preview').stage(Stage.Beta());

      expect(parent.helpInformation()).toContain('Run the preview [BETA]');
    });

    it('adds the Beta tag to an explicit command summary', () => {
      const parent = sonarCommand('sonar');
      parent
        .command('preview')
        .description('Long preview description')
        .summary('Preview summary')
        .stage(Stage.Beta());

      expect(parent.helpInformation()).toContain('Preview summary [BETA]');
    });

    it('tags Beta subcommands in a root-help label', () => {
      const root = sonarCommand('sonar');
      const system = root
        .command('system')
        .description('System commands')
        .rootHelp({ category: 'cli' });
      system.command('status').description('Stable status command');
      system.command('preview').description('Preview command').stage(Stage.Beta());

      const help = getCustomRootHelp(root, root.createHelp());

      expect(help).toContain('system (status|preview)');
    });

    it('keeps Beta commands in category declaration order', () => {
      const root = sonarCommand('sonar');
      root.command('first').description('First command').rootHelp({ category: 'verify' });
      root
        .command('preview')
        .description('Preview command')
        .rootHelp({ category: 'verify' })
        .stage(Stage.Beta());
      root.command('last').description('Last command').rootHelp({ category: 'verify' });

      const help = getCustomRootHelp(root, root.createHelp());

      expect(help.indexOf('First command')).toBeLessThan(help.indexOf('[BETA] Preview command'));
      expect(help.indexOf('[BETA] Preview command')).toBeLessThan(help.indexOf('Last command'));
    });

    it('warns once for the command in the current CLI version', async () => {
      const state = getDefaultState(VERSION);
      loadStateSpy = spyOn(stateManager, 'loadState').mockReturnValue(state);
      updateStateSpy = spyOn(stateManager, 'updateState').mockImplementation((update) =>
        update(state),
      );
      const command = sonarCommand('preview')
        .stage(Stage.Beta())
        .anonymousAction((_ctx) => {});

      await command.parseAsync([], { from: 'user' });
      await command.parseAsync([], { from: 'user' });

      const warnings = ui.calls.filter((call) => call.method === 'info');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.args[0]).toBe("'preview' is in beta and may change.");
      expect(state.config.betaCommandWarnings).toEqual({ preview: VERSION });
      expect(updateStateSpy).toHaveBeenCalledTimes(1);
    });

    it('warns independently for each Beta command', async () => {
      const state = getDefaultState(VERSION);
      loadStateSpy = spyOn(stateManager, 'loadState').mockReturnValue(state);
      updateStateSpy = spyOn(stateManager, 'updateState').mockImplementation((update) =>
        update(state),
      );
      const first = sonarCommand('first')
        .stage(Stage.Beta())
        .anonymousAction((_ctx) => {});
      const second = sonarCommand('second')
        .stage(Stage.Beta())
        .anonymousAction((_ctx) => {});

      await first.parseAsync([], { from: 'user' });
      await second.parseAsync([], { from: 'user' });

      expect(ui.calls.filter((call) => call.method === 'info').map((call) => call.args[0])).toEqual(
        ["'first' is in beta and may change.", "'second' is in beta and may change."],
      );
    });

    it('warns again after the CLI version changes', async () => {
      const state = getDefaultState(VERSION);
      state.config.betaCommandWarnings = { preview: '0.0.1' };
      loadStateSpy = spyOn(stateManager, 'loadState').mockReturnValue(state);
      updateStateSpy = spyOn(stateManager, 'updateState').mockImplementation((update) =>
        update(state),
      );
      const command = sonarCommand('preview')
        .stage(Stage.Beta())
        .anonymousAction((_ctx) => {});

      await command.parseAsync([], { from: 'user' });

      expect(ui.calls.filter((call) => call.method === 'info')).toHaveLength(1);
      expect(state.config.betaCommandWarnings).toEqual({ preview: VERSION });
    });

    it('warns once per process when state cannot be loaded', async () => {
      loadStateSpy = spyOn(stateManager, 'loadState').mockImplementation(() => {
        throw new Error('State is unreadable');
      });
      const command = sonarCommand('preview-with-unreadable-state')
        .stage(Stage.Beta())
        .anonymousAction((_ctx) => {});

      await command.parseAsync([], { from: 'user' });
      await command.parseAsync([], { from: 'user' });

      const warnings = ui.calls.filter((call) => call.method === 'info');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.args[0]).toBe(
        "'preview-with-unreadable-state' is in beta and may change.",
      );
    });

    it('stores an optional LaunchDarkly flag key for Private Beta', () => {
      const open = sonarCommand('open').stage(Stage.Beta());
      const gated = sonarCommand('gated', {
        runtime: createCliRuntime({ isPrivateBetaEnabled: () => true }),
      }).stage(Stage.Beta('cli.beta.preview'));

      expect(open.lifecycle).toEqual({ stage: 'beta' });
      expect(gated.lifecycle).toEqual({ stage: 'beta', betaFlagKey: 'cli.beta.preview' });
    });

    it('registers Private Beta only when the runtime gate allows it', () => {
      const enabled = sonarCommand('root', {
        runtime: createCliRuntime({
          isPrivateBetaEnabled: (key) => key === 'cli.beta.preview',
        }),
      });
      enabled.command('gated').stage(Stage.Beta('cli.beta.preview'));
      expect(enabled.commands.map((c) => c.name())).toContain('gated');

      const denied = sonarCommand('root', {
        runtime: createCliRuntime({ isPrivateBetaEnabled: () => false }),
      });
      denied.command('gated').stage(Stage.Beta('cli.beta.preview'));
      expect(denied.commands.map((c) => c.name())).not.toContain('gated');
    });
  });

  // ─── stage(Stage.Deprecated()) ────────────────────────────────────────────

  describe('stage(Stage.Deprecated())', () => {
    it('marks the command as Deprecated and keeps it visible', () => {
      const parent = sonarCommand('sonar');
      const command = parent
        .command('legacy')
        .description('Legacy command')
        .stage(Stage.Deprecated({ sinceVersion: '1.8', replacement: null }));

      expect(command.lifecycle).toEqual({
        stage: 'deprecated',
        sinceVersion: '1.8',
        replacement: null,
      });
      expect(parent.createHelp().visibleCommands(parent)).toContain(command);
    });

    it('stores a replacement', () => {
      const command = sonarCommand('legacy').stage(
        Stage.Deprecated({ sinceVersion: '1.8', replacement: 'sonar update' }),
      );

      expect(command.lifecycle).toEqual({
        stage: 'deprecated',
        sinceVersion: '1.8',
        replacement: 'sonar update',
      });
    });

    it('adds the Deprecated tag to command help', () => {
      const command = sonarCommand('legacy')
        .description('Legacy command')
        .stage(Stage.Deprecated({ sinceVersion: '1.8', replacement: null }));

      expect(command.helpInformation()).toContain('Legacy command [DEPRECATED]');
    });

    it('tags Deprecated subcommands in a root-help label', () => {
      const root = sonarCommand('sonar');
      const system = root
        .command('system')
        .description('System commands')
        .rootHelp({ category: 'cli' });
      system.command('status').description('Stable status command');
      system
        .command('legacy')
        .description('Legacy command')
        .stage(Stage.Deprecated({ sinceVersion: '1.8', replacement: null }));

      const help = getCustomRootHelp(root, root.createHelp());

      expect(help).toContain('system (status|legacy)');
    });

    it('warns on every invocation', async () => {
      const command = sonarCommand('legacy')
        .stage(Stage.Deprecated({ sinceVersion: '1.8', replacement: null }))
        .anonymousAction((_ctx) => {});

      await command.parseAsync([], { from: 'user' });
      await command.parseAsync([], { from: 'user' });

      const warnings = ui.calls.filter((call) => call.method === 'warn');
      expect(warnings).toHaveLength(2);
      expect(warnings[0]?.args[0]).toBe(
        "'legacy' is deprecated since 1.8 and will be removed in a future version. There is no replacement.",
      );
      expect(warnings[1]?.args[0]).toBe(
        "'legacy' is deprecated since 1.8 and will be removed in a future version. There is no replacement.",
      );
    });

    it('includes the replacement in the warning when provided', async () => {
      const command = sonarCommand('self-update')
        .stage(Stage.Deprecated({ sinceVersion: '1.2', replacement: 'sonar update' }))
        .anonymousAction((_ctx) => {});

      await command.parseAsync([], { from: 'user' });

      const warning = ui.calls.find((call) => call.method === 'warn');
      expect(warning?.args[0]).toBe(
        "'self-update' is deprecated since 1.2 and will be removed in a future version. Use 'sonar update' instead.",
      );
    });

    it('qualifies the deprecation warning with the program name', async () => {
      const root = sonarCommand('sonar');
      root
        .command('verify')
        .stage(Stage.Deprecated({ sinceVersion: '0.14', replacement: 'sonar analyze' }))
        .anonymousAction((_ctx) => {});

      await root.parseAsync(['verify'], { from: 'user' });

      const warning = ui.calls.find((call) => call.method === 'warn');
      expect(warning?.args[0]).toBe(
        "'sonar verify' is deprecated since 0.14 and will be removed in a future version. Use 'sonar analyze' instead.",
      );
    });

    it('uses Deprecated when it is assigned after Beta', () => {
      const command = sonarCommand('legacy')
        .stage(Stage.Beta())
        .stage(Stage.Deprecated({ sinceVersion: '1.8', replacement: null }));

      expect(command.lifecycle).toEqual({
        stage: 'deprecated',
        sinceVersion: '1.8',
        replacement: null,
      });
    });

    it('re-attaches a command that was hidden as Alpha', () => {
      const parent = sonarCommand('sonar');
      const command = parent.command('legacy').description('Legacy command');
      command.stage(Stage.Alpha);

      expect(parent.commands).not.toContain(command);

      command.stage(Stage.Deprecated({ sinceVersion: '1.8', replacement: null }));

      expect(parent.commands).toContain(command);
      expect(parent.helpInformation()).toContain('Legacy command [DEPRECATED]');
    });
  });

  // ─── createCommand() ──────────────────────────────────────────────────────

  describe('createCommand()', () => {
    it('returns a SonarCommand instance', () => {
      expect(sonarCommand().createCommand('sub')).toBeInstanceOf(SonarCommand);
    });
  });

  describe('commandAndSubcommand()', () => {
    function commandAt(path: string): SonarCommand {
      const root = sonarCommand('sonar');
      let current: SonarCommand = root;
      for (const name of path.split(' ')) {
        current = current.command(name);
      }
      return current;
    }

    it('returns the top-level command and a null remainder', () => {
      expect(commandAt('auth').commandAndSubcommand()).toEqual({
        command: 'auth',
        subcommand: null,
      });
    });

    it('returns the remainder of a nested command path', () => {
      expect(commandAt('auth login').commandAndSubcommand()).toEqual({
        command: 'auth',
        subcommand: 'login',
      });
    });

    it('joins multiple remainder segments with a space', () => {
      expect(commandAt('analyze secrets check').commandAndSubcommand()).toEqual({
        command: 'analyze',
        subcommand: 'secrets check',
      });
    });

    it('uses a passthrough remainder when set', () => {
      const command = commandAt('context');
      command.setPassthroughSubcommand('get-source');
      expect(command.commandAndSubcommand()).toEqual({
        command: 'context',
        subcommand: 'get-source',
      });
    });

    it('honors an explicit null passthrough remainder', () => {
      const command = commandAt('context child');
      command.setPassthroughSubcommand(null);
      expect(command.commandAndSubcommand()).toEqual({
        command: 'context',
        subcommand: null,
      });
    });
  });

  // ─── rejectUnknownSubcommands() ───────────────────────────────────────────

  describe('rejectUnknownSubcommands()', () => {
    let parent: SonarCommand;
    let parentAction: ReturnType<typeof mock>;
    let subAction: ReturnType<typeof mock>;

    beforeEach(() => {
      parentAction = mock(() => {});
      subAction = mock(() => {});
      parent = sonarCommand('parent');
      parent.exitOverride().configureOutput({ writeErr: () => {} });
      parent.rejectUnknownSubcommands().anonymousAction(parentAction);
      parent.command('build').anonymousAction(subAction);
    });

    it('reports an unknown subcommand with a "Did you mean?" suggestion', async () => {
      let caught: { code?: string; message?: string } | undefined;
      try {
        await parent.parseAsync(['buil'], { from: 'user' });
      } catch (err) {
        caught = err as { code?: string; message?: string };
      }
      expect(caught?.code).toBe('commander.unknownCommand');
      expect(caught?.message).toContain("unknown command 'buil'");
      expect(caught?.message).toContain('(Did you mean build?)');
    });

    it('still runs the parent action when no excess args are given', async () => {
      await parent.parseAsync([], { from: 'user' });
      expect(parentAction).toHaveBeenCalledTimes(1);
    });

    it('still dispatches to a known subcommand', async () => {
      await parent.parseAsync(['build'], { from: 'user' });
      expect(subAction).toHaveBeenCalledTimes(1);
    });
  });

  // ─── anonymousAction() ────────────────────────────────────────────────────

  describe('anonymousAction()', () => {
    it('calls the handler with CommandInvocationContext as first argument', async () => {
      const handler = mock((_ctx: CommandInvocationContext) => {});
      const cmd = sonarCommand();
      cmd.anonymousAction(handler);
      await cmd.parseAsync([], { from: 'user' });
      expect(handler).toHaveBeenCalledTimes(1);
      const receivedContext = handler.mock.calls[0][0];
      expect(receivedContext).toBeInstanceOf(CommandInvocationContext);
      expect(receivedContext.isAlphaEligible()).toBe(false);
      expect(receivedContext.isBetaEligible()).toBe(false);
    });

    it('sets isAlphaEligible() when command has Stage.Alpha and alpha is enabled', async () => {
      process.env[ALPHA_ENV_VAR] = 'true';
      const handler = mock((_ctx: CommandInvocationContext) => {});
      const cmd = sonarCommand({
        runtime: createCliRuntime({ isAlphaEnabled: true }),
      });
      cmd.stage(Stage.Alpha).anonymousAction(handler);
      await cmd.parseAsync([], { from: 'user' });
      const receivedContext = handler.mock.calls[0][0];
      expect(receivedContext.isAlphaEligible()).toBe(true);
      expect(receivedContext.isBetaEligible()).toBe(false);
    });

    it('sets isBetaEligible() for Open Beta', async () => {
      const handler = mock((_ctx: CommandInvocationContext) => {});
      const cmd = sonarCommand();
      cmd.stage(Stage.Beta()).anonymousAction(handler);
      await cmd.parseAsync([], { from: 'user' });
      const receivedContext = handler.mock.calls[0][0];
      expect(receivedContext.isAlphaEligible()).toBe(false);
      expect(receivedContext.isBetaEligible()).toBe(true);
    });

    it('sets isBetaEligible() for Private Beta when the user is entitled', async () => {
      const handler = mock((_ctx: CommandInvocationContext) => {});
      const cmd = sonarCommand({
        runtime: createCliRuntime({
          isPrivateBetaEnabled: (key) => key === 'cli.beta.demo',
        }),
      });
      cmd.stage(Stage.Beta('cli.beta.demo')).anonymousAction(handler);
      await cmd.parseAsync([], { from: 'user' });
      const receivedContext = handler.mock.calls[0][0];
      expect(receivedContext.isBetaEligible()).toBe(true);
    });

    it('catches handler errors and sets process.exitCode to 1', async () => {
      const cmd = sonarCommand();
      cmd.anonymousAction((_ctx) => {
        throw new Error('handler error');
      });
      await cmd.parseAsync([], { from: 'user' });
      expect(process.exitCode).toBe(1);
    });

    it('catches handler errors and outputs the error message', async () => {
      const cmd = sonarCommand();
      cmd.anonymousAction((_ctx) => {
        throw new Error('handler error');
      });
      await cmd.parseAsync([], { from: 'user' });
      const errCall = ui.calls.find((c) => c.method === 'error');
      expect(errCall?.args[0]).toBe('handler error');
    });

    it('ctx.recordTelemetry queues items before a thrown CommandFailedError', async () => {
      const cmd = sonarCommand();
      cmd.anonymousAction((ctx) => {
        ctx.recordTelemetry(
          new TelemetryFact('CliAnalysisCompleted', {
            caller_command: 'analyze secrets',
            analyzer: 'sonar-secrets',
            analysis_id: 'id-2',
            findings_count: 1,
            exit_code: 51,
            errors_count: 0,
            failures_count: 0,
            scan_duration_ms: 2,
            details: '',
          }),
        );
        throw new CommandFailedError('secrets found', { exitCode: 51 });
      });
      await cmd.parseAsync([], { from: 'user' });
      expect(process.exitCode).toBe(51);
      expect(cmd.invocationContext?.telemetryFacts()).toHaveLength(1);
    });
  });

  // ─── authenticatedAction() ────────────────────────────────────────────────

  describe('authenticatedAction()', () => {
    it('calls handler with CommandAuthenticatedInvocationContext as first argument', async () => {
      const mocked = mockAuthResolver(FAKE_AUTH);
      resolveAuthSpy = mocked.resolveAuthSpy;
      const handler = mock((_ctx: CommandAuthenticatedInvocationContext) => Promise.resolve());
      const cmd = sonarCommand({ runtime: mocked.runtime });
      cmd.authenticatedAction(handler);
      await cmd.parseAsync([], { from: 'user' });
      expect(handler).toHaveBeenCalledTimes(1);
      const receivedContext = handler.mock.calls[0][0];
      expect(receivedContext.auth).toBe(FAKE_AUTH);
      expect(receivedContext.isAlphaEligible()).toBe(false);
      expect(receivedContext.isBetaEligible()).toBe(false);
    });

    it('does not call handler when not authenticated', async () => {
      const mocked = mockAuthResolver(null);
      resolveAuthSpy = mocked.resolveAuthSpy;
      const handler = mock(() => Promise.resolve());
      const cmd = sonarCommand({ runtime: mocked.runtime });
      cmd.authenticatedAction(handler);
      await cmd.parseAsync([], { from: 'user' });
      expect(handler).not.toHaveBeenCalled();
    });

    it('sets process.exitCode to 1 when not authenticated', async () => {
      const mocked = mockAuthResolver(null);
      resolveAuthSpy = mocked.resolveAuthSpy;
      const cmd = sonarCommand({ runtime: mocked.runtime });
      cmd.authenticatedAction(() => Promise.resolve());
      await cmd.parseAsync([], { from: 'user' });
      expect(process.exitCode).toBe(1);
    });

    it('outputs separate-terminal login guidance', async () => {
      const mocked = mockAuthResolver(null);
      resolveAuthSpy = mocked.resolveAuthSpy;
      const cmd = sonarCommand({ runtime: mocked.runtime });
      cmd.authenticatedAction(() => Promise.resolve());
      await cmd.parseAsync([], { from: 'user' });
      const errCall = ui.calls.find((c) => c.method === 'error');
      expect(errCall?.args[0]).toContain('Not authenticated');
      const hint = ui.calls.find((c) => c.method === 'print')?.args[0];
      expect(hint).toContain("Run 'sonar auth login' in a separate terminal");
      expect(hint).toContain('Do not paste a token');
    });

    it('catches handler errors and sets process.exitCode', async () => {
      const mocked = mockAuthResolver(FAKE_AUTH);
      resolveAuthSpy = mocked.resolveAuthSpy;
      const cmd = sonarCommand({ runtime: mocked.runtime });
      cmd.authenticatedAction(() => {
        throw new CommandFailedError('handler failed', { exitCode: 5 });
      });
      await cmd.parseAsync([], { from: 'user' });
      expect(process.exitCode).toBe(5);
    });

    it('does not touch process.exitCode when a Result-returning handler resolves Ok', async () => {
      const mocked = mockAuthResolver(FAKE_AUTH);
      resolveAuthSpy = mocked.resolveAuthSpy;
      const cmd = sonarCommand({ runtime: mocked.runtime });
      cmd.authenticatedAction(() => okAsync(undefined));
      await cmd.parseAsync([], { from: 'user' });
      expect(process.exitCode).toBe(0);
    });

    it('collapses a Result-returning handler that resolves Err, same as a thrown error', async () => {
      const mocked = mockAuthResolver(FAKE_AUTH);
      resolveAuthSpy = mocked.resolveAuthSpy;
      const cmd = sonarCommand({ runtime: mocked.runtime });
      cmd.authenticatedAction(() =>
        errAsync(new CommandFailedError('handler failed', { exitCode: 5 })),
      );
      await cmd.parseAsync([], { from: 'user' });
      expect(process.exitCode).toBe(5);
      const errCall = ui.calls.find((c) => c.method === 'error');
      expect(errCall?.args[0]).toBe('handler failed');
    });

    it('sets isAlphaEligible() when command has Stage.Alpha and alpha is enabled', async () => {
      process.env[ALPHA_ENV_VAR] = 'true';
      const mocked = mockAuthResolver(FAKE_AUTH);
      resolveAuthSpy = mocked.resolveAuthSpy;
      const handler = mock((_ctx: CommandAuthenticatedInvocationContext) => Promise.resolve());
      const cmd = sonarCommand({
        runtime: createCliRuntime({ authResolver: mocked.authResolver, isAlphaEnabled: true }),
      });
      cmd.stage(Stage.Alpha).authenticatedAction(handler);
      await cmd.parseAsync([], { from: 'user' });
      expect(handler).toHaveBeenCalledTimes(1);
      const receivedContext = handler.mock.calls[0][0];
      expect(receivedContext.isAlphaEligible()).toBe(true);
      expect(receivedContext.isBetaEligible()).toBe(false);
    });

    it('sets isBetaEligible() for Open Beta', async () => {
      const mocked = mockAuthResolver(FAKE_AUTH);
      resolveAuthSpy = mocked.resolveAuthSpy;
      const handler = mock((_ctx: CommandAuthenticatedInvocationContext) => Promise.resolve());
      const cmd = sonarCommand({ runtime: mocked.runtime });
      cmd.stage(Stage.Beta()).authenticatedAction(handler);
      await cmd.parseAsync([], { from: 'user' });
      expect(handler).toHaveBeenCalledTimes(1);
      const receivedContext = handler.mock.calls[0][0];
      expect(receivedContext.isAlphaEligible()).toBe(false);
      expect(receivedContext.isBetaEligible()).toBe(true);
    });
  });

  // ─── staged options ───────────────────────────────────────────────────────

  describe('staged options', () => {
    function commandWithStagedOption(
      option: SonarOption,
      runtime?: { isAlphaEnabled?: boolean; isPrivateBetaEnabled?: (flagKey: string) => boolean },
    ): SonarCommand {
      const cmd = sonarCommand('cmd', {
        runtime: createCliRuntime({
          isAlphaEnabled: runtime?.isAlphaEnabled,
          isPrivateBetaEnabled: runtime?.isPrivateBetaEnabled,
        }),
      });
      cmd.addOption(option).anonymousAction(() => {});
      cmd.exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
      return cmd;
    }

    async function parseUnknownOption(
      cmd: SonarCommand,
      args: string[],
    ): Promise<{ code?: string; message?: string }> {
      try {
        await cmd.parseAsync(args, { from: 'user' });
        return {};
      } catch (err) {
        return err as { code?: string; message?: string };
      }
    }

    it('creates SonarOption instances from .option()', () => {
      const cmd = sonarCommand('cmd').option('--plain', 'A plain option');
      expect(cmd.options[0]).toBeInstanceOf(SonarOption);
      expect(cmd.options[0]?.lifecycle).toEqual({ stage: 'stable' });
    });

    it('throws when staging a mandatory option', () => {
      expect(() =>
        new SonarOption('--need', 'Required').makeOptionMandatory().stage(Stage.Alpha),
      ).toThrow("Cannot stage a required option as Alpha or Beta: '--need'");
    });

    it('throws when adding a staged option that was later made mandatory', () => {
      const option = new SonarOption('--need', 'Required').stage(Stage.Alpha).makeOptionMandatory();
      expect(() =>
        sonarCommand('cmd', {
          runtime: createCliRuntime({ isAlphaEnabled: true }),
        }).addOption(option),
      ).toThrow("Cannot stage a required option as Alpha or Beta: '--need'");
    });

    it('allows staging an option that takes a required argument', () => {
      const cmd = commandWithStagedOption(
        new SonarOption('--file <path>', 'File to preview').stage(Stage.Alpha),
        { isAlphaEnabled: true },
      );

      expect(cmd.options.map((option) => option.long)).toContain('--file');
    });

    it('omits an Alpha option from help and treats it as unknown when alpha is disabled', async () => {
      const cmd = commandWithStagedOption(
        new SonarOption('--preview', 'Preview the plan').stage(Stage.Alpha),
      );

      expect(cmd.helpInformation()).not.toContain('--preview');
      const caught = await parseUnknownOption(cmd, ['--preview']);
      expect(caught.code).toBe('commander.unknownOption');
      expect(caught.message).toContain("unknown option '--preview'");
    });

    it('registers an Alpha option with an [ALPHA] tag when alpha is enabled', async () => {
      const handler = mock(() => {});
      const cmd = sonarCommand('cmd', {
        runtime: createCliRuntime({ isAlphaEnabled: true }),
      });
      cmd
        .addOption(new SonarOption('--preview', 'Preview the plan').stage(Stage.Alpha))
        .anonymousAction(handler);

      expect(cmd.helpInformation()).toContain('--preview');
      expect(cmd.helpInformation()).toContain('Preview the plan [ALPHA]');
      expect(cmd.options[0]?.description).toBe('Preview the plan');

      await cmd.parseAsync(['--preview'], { from: 'user' });
      expect(handler).toHaveBeenCalledTimes(1);
      const warning = ui.calls.find((call) => call.method === 'info');
      expect(warning?.args[0]).toBe(
        "'--preview' is in alpha; may change or be removed without notice.",
      );
    });

    it('lists Alpha options in a separate group at the bottom of help', () => {
      const cmd = sonarCommand('cmd', {
        runtime: createCliRuntime({ isAlphaEnabled: true }),
      });
      cmd.option('--stable', 'A stable option');
      cmd.addOption(new SonarOption('--preview', 'Preview the plan').stage(Stage.Alpha));

      expect(cmd.helpInformation()).toBe(
        [
          'Usage: cmd [options]',
          '',
          'Options:',
          '  --stable    A stable option',
          '  -h, --help  display help for command',
          '',
          '  --preview   Preview the plan [ALPHA]',
          '',
        ].join('\n'),
      );
    });

    it('keeps Open Beta options visible with a [BETA] tag and warns once on use', async () => {
      const state = getDefaultState(VERSION);
      loadStateSpy = spyOn(stateManager, 'loadState').mockReturnValue(state);
      updateStateSpy = spyOn(stateManager, 'updateState').mockImplementation((update) =>
        update(state),
      );
      const cmd = commandWithStagedOption(
        new SonarOption('--preview', 'Preview the plan').stage(Stage.Beta()),
      );

      expect(cmd.helpInformation()).toContain('Preview the plan [BETA]');

      await cmd.parseAsync(['--preview'], { from: 'user' });
      await cmd.parseAsync(['--preview'], { from: 'user' });

      const warnings = ui.calls.filter((call) => call.method === 'info');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.args[0]).toBe("'--preview' is in beta and may change.");
      expect(state.config.betaCommandWarnings).toEqual({ 'cmd --preview': VERSION });
    });

    it('omits a Private Beta option when the flag is off', async () => {
      const cmd = commandWithStagedOption(
        new SonarOption('--preview', 'Preview the plan').stage(Stage.Beta('cli.beta.preview')),
      );

      expect(cmd.helpInformation()).not.toContain('--preview');
      const caught = await parseUnknownOption(cmd, ['--preview']);
      expect(caught.code).toBe('commander.unknownOption');
    });

    it('registers a Private Beta option when the flag is on', () => {
      const cmd = commandWithStagedOption(
        new SonarOption('--preview', 'Preview the plan').stage(Stage.Beta('cli.beta.preview')),
        { isPrivateBetaEnabled: (key) => key === 'cli.beta.preview' },
      );

      expect(cmd.helpInformation()).toContain('Preview the plan [BETA]');
    });

    it('tags staged options in the custom root help menu', () => {
      const root = sonarCommand('sonar');
      root.addOption(new SonarOption('--preview', 'Preview the plan').stage(Stage.Beta()));

      expect(getCustomRootHelp(root, root.createHelp())).toContain('Preview the plan [BETA]');
    });

    it('allows deprecating a required option', () => {
      const option = new SonarOption('--need', 'Required')
        .makeOptionMandatory()
        .stage(Stage.Deprecated({ sinceVersion: '1.8', replacement: null }));

      expect(option.lifecycle.stage).toBe('deprecated');
      expect(sonarCommand('cmd').addOption(option).helpInformation()).toContain('--need');
    });

    it('keeps Deprecated options visible with a [DEPRECATED] tag and warns on every use', async () => {
      const cmd = commandWithStagedOption(
        new SonarOption('--legacy', 'Legacy flag').stage(
          Stage.Deprecated({ sinceVersion: '1.8', replacement: '--next' }),
        ),
      );

      expect(cmd.helpInformation()).toContain('Legacy flag [DEPRECATED]');

      await cmd.parseAsync(['--legacy'], { from: 'user' });
      await cmd.parseAsync(['--legacy'], { from: 'user' });

      const warnings = ui.calls.filter((call) => call.method === 'warn');
      expect(warnings).toHaveLength(2);
      expect(warnings[0]?.args[0]).toBe(
        "'--legacy' is deprecated since 1.8 and will be removed in a future version. Use '--next' instead.",
      );
    });

    it('does not warn about a Deprecated option that was not passed', async () => {
      const cmd = commandWithStagedOption(
        new SonarOption('--legacy', 'Legacy flag').stage(
          Stage.Deprecated({ sinceVersion: '1.8', replacement: null }),
        ),
      );

      await cmd.parseAsync([], { from: 'user' });

      expect(ui.calls.filter((call) => call.method === 'warn')).toHaveLength(0);
    });

    it('tags Deprecated options in the custom root help menu', () => {
      const root = sonarCommand('sonar');
      root.addOption(
        new SonarOption('--legacy', 'Legacy flag').stage(
          Stage.Deprecated({ sinceVersion: '1.8', replacement: null }),
        ),
      );

      expect(getCustomRootHelp(root, root.createHelp())).toContain('Legacy flag [DEPRECATED]');
    });
  });
});
