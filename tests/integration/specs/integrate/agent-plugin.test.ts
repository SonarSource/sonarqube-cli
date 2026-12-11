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

import { delimiter, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { type CliResult, TestHarness } from '../../harness';
import type { File } from '../../harness/file';
import { IS_WINDOWS } from '../../harness/platform.ts';
import { installRecordingStub, type StubResponse } from '../../harness/recording-stub.ts';
import { chooseCustomize } from './integrate-test-helpers.ts';
import { findInstalledFeature } from './state-helpers.ts';

const INTEGRATION_IDS: Record<string, string> = { claude: 'claude-code', copilot: 'copilot-cli' };
const integrationId = (agent: string): string => INTEGRATION_IDS[agent] ?? agent;

// OpenCode retries an empty plugin list while its plugin service starts.
const OPENCODE_EXTRA_LIST_ATTEMPTS = 5;
const coldStartRetries = (empty: string) =>
  Array.from({ length: OPENCODE_EXTRA_LIST_ATTEMPTS }, () => ({ stdout: empty }));

const AGENTS = [
  {
    agent: 'claude',
    binary: 'claude',
    empty: '[]',
    installed: '[{"id":"sonarqube@other-marketplace","scope":"user","enabled":false}]',
    commands: [['plugin', 'install', 'sonarqube@claude-plugins-official', '--scope', 'user']],
  },
  {
    agent: 'codex',
    binary: 'codex',
    empty: '{"installed":[],"available":[{"name":"sonarqube"}]}',
    installed: '{"installed":[{"pluginId":"sonarqube@sonar"}]}',
    commands: [
      ['plugin', 'marketplace', 'add', 'SonarSource/sonarqube-agent-plugins'],
      ['plugin', 'add', 'sonarqube@sonar'],
    ],
  },
  {
    agent: 'copilot',
    binary: 'copilot',
    empty: '[]',
    installed: '[{"name":"sonarqube","enabled":false}]',
    commands: [['plugin', 'install', 'sonarqube@awesome-copilot']],
  },
  {
    agent: 'antigravity',
    binary: 'agy',
    empty: '[]',
    installed: '[{"name":"sonarqube"}]',
    commands: [['plugin', 'install', 'https://github.com/SonarSource/sonarqube-agent-plugins']],
  },
  {
    agent: 'devin',
    binary: 'devin',
    empty: 'No plugins installed.',
    installed: 'Installed plugins\n\n  • sonarqube v2.7.0',
    commands: [['plugins', 'install', '--local', '--yes', 'SonarSource/sonarqube-agent-plugins']],
  },
  {
    agent: 'opencode',
    binary: 'opencode',
    empty: 'No plugins found',
    installed:
      'ID          VERSION  SOURCE\r\nsonarqube   2.7.0    github:SonarSource/sonarqube-agent-plugins#master',
    commands: [['plugin', 'add', 'github:SonarSource/sonarqube-agent-plugins#master']],
  },
  {
    agent: 'pi',
    binary: 'pi',
    empty: 'No packages installed.',
    installed: 'User packages:\n  git:github.com/SonarSource/sonarqube-agent-plugins@v3.0.0',
    commands: [['install', 'git:github.com/SonarSource/sonarqube-agent-plugins']],
  },
];

describe('agent plugin installation', () => {
  let harness: TestHarness;
  let binDir: string;
  let invocationFile: string;

  beforeEach(async () => {
    harness = await TestHarness.create();
    harness.state().withSecretsBinaryInstalled();
    const server = await harness.newFakeServer().withAuthToken('test-token').start();
    harness.withAuth(server.baseUrl(), 'test-token');
    binDir = harness.userHome.dir('bin').path;
    invocationFile = harness.cliHome.file('plugin-invocations.jsonl').path;
    harness.withExtraEnv({ PATH: [binDir, process.env.PATH].join(delimiter) });
  });

  afterEach(async () => {
    await harness.dispose();
  });

  function stub(binary: string, sequence: readonly StubResponse[]): void {
    installRecordingStub(join(binDir, IS_WINDOWS ? `${binary}.exe` : binary), {
      invocationsFile: invocationFile,
      sequence: [...(binary === 'opencode' ? [{ stdout: 'opencode v2.4.3' }] : []), ...sequence],
    });
  }

  function allInvocations(): string[][] {
    const file = harness.cliHome.file('plugin-invocations.jsonl');
    return file.exists()
      ? file
          .asText()
          .trim()
          .split('\n')
          .map((line) => (JSON.parse(line) as { argv: string[] }).argv)
      : [];
  }

  function invocations(): string[][] {
    return allInvocations().filter((argv) => argv[0] !== '--version');
  }

  for (const { agent, binary, empty, installed, commands } of AGENTS) {
    // Codex has its own install flow, covered below.
    if (agent !== 'codex') {
      it(`${agent} installs and verifies its missing plugin`, async () => {
        stub(binary, [
          { stdout: empty },
          ...(agent === 'opencode' ? coldStartRetries(empty) : []),
          ...commands.map(() => ({})),
          { stdout: installed },
        ]);
        const result = await harness.run(`integrate ${agent} --non-interactive`);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('     SonarQube plugin installed.');
        if (agent === 'opencode')
          expect(allInvocations().filter((argv) => argv[0] === '--version')).toEqual([
            ['--version'],
          ]);
        expect(result.stdout.match(/Installing (?:the )?SonarQube plugin/g)).toHaveLength(1);
        expect(result.stdout).not.toMatch(/✓\s+SonarQube plugin installed\./);
        expect(result.stdout.indexOf('SonarQube plugin installed.')).toBeLessThan(
          result.stdout.indexOf('Setup complete!'),
        );
        expect(result.stdout.slice(0, result.stdout.indexOf('Installing'))).toContain(
          'SonarQube plugin',
        );
        expect(result.stdout.slice(result.stdout.lastIndexOf('Installed'))).toContain(
          'SonarQube plugin',
        );
        expect(
          findInstalledFeature(harness, integrationId(agent), 'agent-plugin', 'global'),
        ).toBeDefined();
        expect(invocations().filter((args) => !args.includes('list'))).toEqual(commands);
        expect(invocations().at(-1)).toEqual(invocations()[0]);
      }, 30000);
    }

    it(`${agent} lets Customize skip a missing plugin without installing it`, async () => {
      // Codex first reads its marketplaces, then lists the official catalog.
      stub(binary, [
        ...(agent === 'codex' ? [{ stdout: '{"marketplaces":[]}' }] : []),
        { stdout: empty },
      ]);
      const session = harness.runInteractive(`integrate ${agent}`);
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      await session.waitText('Install SonarQube plugin?');
      expect(invocations()).toHaveLength(agent === 'codex' ? 2 : 1);
      session.write('n');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      expect(invocations()).toHaveLength(agent === 'codex' ? 2 : 1);
      expect(result.stdout).not.toContain('Plugin setup remaining');
      if (agent === 'opencode')
        expect(allInvocations()).toEqual([['--version'], ['plugin', 'list']]);
      expect(
        result.stdout.slice(
          result.stdout.lastIndexOf('Installed'),
          result.stdout.indexOf('Not installed'),
        ),
      ).not.toContain('SonarQube plugin');
      expect(harness.stateJsonFile.asText()).not.toContain('agent-plugin');
    }, 30000);

    // Codex has its own install flow, covered below.
    if (agent !== 'codex') {
      it(`${agent} installs the plugin when Customize accepts it`, async () => {
        stub(binary, [
          // Customize inspects the installed plugins once before prompting.
          { stdout: empty },
          { stdout: empty },
          ...(agent === 'opencode' ? coldStartRetries(empty) : []),
          ...commands.map(() => ({})),
          { stdout: installed },
        ]);
        const session = harness.runInteractive(`integrate ${agent}`);
        await chooseCustomize(session);
        await session.accept('Install secrets detection?');
        await session.accept('Install MCP server?');
        await session.accept('Install SonarQube plugin?');
        const result = await session.waitFinish();
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('     SonarQube plugin installed.');
        if (agent === 'opencode')
          expect(allInvocations().filter((argv) => argv[0] === '--version')).toEqual([
            ['--version'],
          ]);
        expect(result.stdout.match(/Installing (?:the )?SonarQube plugin/g)).toHaveLength(1);
        expect(result.stdout).not.toMatch(/✓\s+SonarQube plugin installed\./);
        expect(invocations().filter((args) => !args.includes('list'))).toEqual(commands);
      }, 30000);
    }

    if (agent !== 'codex') {
      it(`${agent} leaves an existing plugin alone`, async () => {
        stub(binary, [{ stdout: installed }]);
        const result = await harness.run(`integrate ${agent} --non-interactive`);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('     SonarQube plugin already installed');
        expect(result.stdout).not.toMatch(/ℹ\s+SonarQube plugin/);
        expect(invocations()).toHaveLength(1);
        expect(
          findInstalledFeature(harness, integrationId(agent), 'agent-plugin', 'global'),
        ).toBeDefined();
      }, 30000);
    }
  }

  // Codex removal has its own checks, covered in the "Codex removal" block.
  it.each([
    {
      agent: 'copilot',
      binary: 'copilot',
      present: '[{"name":"sonarqube","marketplace":"awesome-copilot","source":"installed"}]',
      empty: '[]',
      remove: ['plugin', 'uninstall', 'sonarqube@awesome-copilot'],
    },
    {
      agent: 'antigravity',
      binary: 'agy',
      present: '[{"name":"sonarqube"}]',
      empty: '[]',
      remove: ['plugin', 'uninstall', 'sonarqube'],
    },
    {
      agent: 'devin',
      binary: 'devin',
      present: 'Installed plugins\n\n  • sonarqube v2.7.0',
      empty: 'No plugins installed.',
      remove: ['plugins', 'remove', 'sonarqube', '--local'],
    },
    {
      agent: 'opencode',
      binary: 'opencode',
      present:
        'ID  VERSION  SOURCE\nsonarqube  2.7.0  github:SonarSource/sonarqube-agent-plugins#master',
      empty: 'No plugins found',
      remove: ['plugin', 'remove', 'github:SonarSource/sonarqube-agent-plugins#master'],
    },
    {
      agent: 'pi',
      binary: 'pi',
      present: 'User packages:\n  git:github.com/SonarSource/sonarqube-agent-plugins@v2.7.0',
      empty: 'No packages installed.',
      remove: ['remove', 'git:github.com/SonarSource/sonarqube-agent-plugins@v2.7.0'],
    },
  ])(
    'removes the identified $agent plugin after confirmation',
    async ({ agent, binary, present, empty, remove }) => {
      stub(binary, [{ stdout: present }, { stdout: present }, {}, { stdout: empty }]);
      const session = harness.runInteractive(`integrate ${agent}`);
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      await session.decline('SonarQube plugin (currently installed)  Keep?');
      await session.accept('Proceed with removal?');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      expect(invocations().slice(1, -1)).toEqual([invocations()[0], [...remove]]);
      expect(invocations().at(-1)).toEqual(invocations()[0]);
      expect(result.stdout).toContain('Removed');
    },
    30000,
  );

  it('waits for OpenCode to refresh its plugin list after removal', async () => {
    const present =
      'ID  VERSION  SOURCE\nsonarqube  2.7.0  github:SonarSource/sonarqube-agent-plugins#master';
    stub('opencode', [
      { stdout: present },
      { stdout: present },
      {},
      { stdout: present },
      { stdout: 'No plugins found' },
    ]);
    const session = harness.runInteractive('integrate opencode');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    await session.decline('SonarQube plugin (currently installed)  Keep?');
    await session.accept('Proceed with removal?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(invocations().filter((args) => args[1] === 'remove')).toHaveLength(1);
    expect(invocations().filter((args) => args[1] === 'list')).toHaveLength(4);
    expect(result.stdout).toContain('Removed');
  }, 30000);

  describe('Codex removal', () => {
    const MARKETPLACES = ['plugin', 'marketplace', 'list', '--json'];
    const LIST_LOCAL = ['plugin', 'list', '--json', '--marketplace', 'sonar'];
    const LIST_REMOTE = ['plugin', 'list', '--json', '--marketplace', 'openai-curated-remote'];
    const marketplaces = (source?: string) => ({
      stdout: JSON.stringify({
        marketplaces: source
          ? [{ name: 'sonar', marketplaceSource: { sourceType: 'git', source } }]
          : [],
      }),
    });
    const OURS = marketplaces('https://github.com/SonarSource/sonarqube-agent-plugins.git');
    const NONE = marketplaces();
    const EMPTY = { stdout: '{"installed":[]}' };
    const LOCAL = { stdout: '{"installed":[{"pluginId":"sonarqube@sonar"}]}' };
    const OFFICIAL = {
      stdout:
        '{"installed":[{"pluginId":"sonarqube@openai-curated-remote","installPolicy":"AVAILABLE"}]}',
    };
    const SLOW_REMOTE = { ...EMPTY, delayMs: 8000 };

    async function declineKeepAndConfirm(): Promise<CliResult> {
      const session = harness.runInteractive('integrate codex');
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      await session.decline('SonarQube plugin (currently installed)  Keep?');
      await session.accept('Proceed with removal?');
      return session.waitFinish();
    }

    async function customizeDecliningInstall(): Promise<CliResult> {
      const session = harness.runInteractive('integrate codex');
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      await session.decline('Install SonarQube plugin?');
      return session.waitFinish();
    }

    async function keepOthersAndRemovePlugin(): Promise<CliResult> {
      const session = harness.runInteractive('integrate codex');
      await chooseCustomize(session);
      await session.accept('secrets detection (currently installed)  Keep?');
      await session.accept('MCP server (currently installed)  Keep?');
      await session.decline('SonarQube plugin (currently installed)  Keep?');
      await session.accept('Proceed with removal?');
      return session.waitFinish();
    }

    async function customizeWithoutPluginPrompt(): Promise<CliResult> {
      const session = harness.runInteractive('integrate codex');
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      return session.waitFinish();
    }

    /** Records the plugin through a first install, then scripts the next run separately. */
    async function withRecordedPlugin(next: StubResponse[]): Promise<File> {
      stub('codex', [NONE, {}]);
      await harness.run('integrate codex --non-interactive');
      expect(findInstalledFeature(harness, 'codex', 'agent-plugin', 'global')).toBeDefined();
      // The harness rewrites state before each command, so retain the recorded installation.
      harness.state().withRawState(harness.stateJsonFile.asText());
      // A separate invocations file restarts the scripted replies for the next run.
      const calls = harness.cliHome.file('codex-second-run.jsonl');
      installRecordingStub(join(binDir, IS_WINDOWS ? 'codex.exe' : 'codex'), {
        invocationsFile: calls.path,
        sequence: next,
      });
      return calls;
    }

    function argvs(file: File): string[][] {
      return file.exists()
        ? file
            .asText()
            .trim()
            .split('\n')
            .map((line) => (JSON.parse(line) as { argv: string[] }).argv)
        : [];
    }

    it('removes a copy from our marketplace without listing the remote catalog', async () => {
      stub('codex', [OURS, LOCAL, OURS, LOCAL, {}, OURS, EMPTY, EMPTY]);
      const result = await declineKeepAndConfirm();
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Removed');
      expect(invocations()).toEqual([
        MARKETPLACES,
        LIST_LOCAL,
        MARKETPLACES,
        LIST_LOCAL,
        ['plugin', 'remove', 'sonarqube@sonar'],
        MARKETPLACES,
        LIST_LOCAL,
        LIST_REMOTE,
      ]);
    }, 30000);

    it('removes an official copy found within the time limit', async () => {
      stub('codex', [NONE, OFFICIAL, NONE, OFFICIAL, {}, NONE, EMPTY]);
      const result = await declineKeepAndConfirm();
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Removed');
      expect(invocations()).toContainEqual(['plugin', 'remove', 'sonarqube@openai-curated-remote']);
    }, 30000);

    it('explains that a default-installed copy cannot be removed', async () => {
      stub('codex', [
        NONE,
        {
          stdout:
            '{"installed":[{"pluginId":"sonarqube@openai-curated-remote","installPolicy":"INSTALLED_BY_DEFAULT"}]}',
        },
      ]);
      const result = await customizeWithoutPluginPrompt();
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('installed by default in Codex and cannot be uninstalled');
      expect(invocations()).toEqual([MARKETPLACES, LIST_REMOTE]);
    }, 30000);

    it('lists manual removal steps and forgets a recorded plugin when the check is too slow', async () => {
      const calls = await withRecordedPlugin([NONE, SLOW_REMOTE]);
      const result = await keepOthersAndRemovePlugin();
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('Remove it manually');
      expect(result.stderr).toContain('codex plugin remove sonarqube@openai-curated-remote');
      expect(findInstalledFeature(harness, 'codex', 'agent-plugin', 'global')).toBeUndefined();
      expect(argvs(calls).some((args) => args[1] === 'remove')).toBe(false);
    }, 30000);

    it('forgets a recorded plugin that is gone when Customize declines reinstalling it', async () => {
      await withRecordedPlugin([NONE, EMPTY]);
      const session = harness.runInteractive('integrate codex');
      await chooseCustomize(session);
      await session.accept('secrets detection (currently installed)  Keep?');
      await session.accept('MCP server (currently installed)  Keep?');
      await session.decline('Install SonarQube plugin?');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      expect(findInstalledFeature(harness, 'codex', 'agent-plugin', 'global')).toBeUndefined();
      expect(result.stdout).not.toContain('Removing SonarQube plugin');
      expect(result.stdout).not.toContain('Removed');
    }, 30000);

    it('leaves an unrecorded plugin unchanged when the check is too slow', async () => {
      stub('codex', [NONE, SLOW_REMOTE]);
      const result = await customizeWithoutPluginPrompt();
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(
        'codex plugin check timed out; SonarQube plugin was left unchanged.',
      );
      expect(result.stdout).not.toContain('SonarQube plugin (currently installed)  Keep?');
    }, 30000);

    it('does not offer a copy from a "sonar" marketplace with another source', async () => {
      stub('codex', [marketplaces('https://example.com/fork.git'), EMPTY]);
      const result = await customizeDecliningInstall();
      expect(result.exitCode).toBe(0);
      expect(invocations()).toEqual([MARKETPLACES, LIST_REMOTE]);
      expect(result.stdout).not.toContain('SonarQube plugin (currently installed)  Keep?');
    }, 30000);

    it('leaves an unrecorded plugin unchanged when the remote check fails', async () => {
      stub('codex', [OURS, EMPTY, { exitCode: 1 }]);
      const result = await customizeWithoutPluginPrompt();
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('Could not check whether SonarQube plugin is installed');
      expect(invocations().some((args) => args[1] === 'remove')).toBe(false);
    }, 30000);
  });

  it('does not remove a different plugin if its identity changes after confirmation', async () => {
    stub('claude', [
      { stdout: '[{"id":"sonarqube@first","scope":"user"}]' },
      { stdout: '[{"id":"sonarqube@second","scope":"user"}]' },
    ]);
    const session = harness.runInteractive('integrate claude');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    await session.decline('SonarQube plugin (currently installed)  Keep?');
    await session.accept('Proceed with removal?');
    const result = await session.waitFinish();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('plugin changed or could not be identified');
    expect(invocations()).toEqual([
      ['plugin', 'list', '--json'],
      ['plugin', 'list', '--json'],
    ]);
  }, 30000);

  it('does not claim removal when the agent reports an uninstall failure', async () => {
    const present = '[{"id":"sonarqube@claude-plugins-official","scope":"user"}]';
    stub('claude', [{ stdout: present }, { stdout: present }, { exitCode: 1 }]);
    const session = harness.runInteractive('integrate claude');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    await session.decline('SonarQube plugin (currently installed)  Keep?');
    await session.accept('Proceed with removal?');
    const result = await session.waitFinish();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Could not remove the SonarQube plugin');
    expect(result.stderr).toContain(
      'claude plugin uninstall sonarqube@claude-plugins-official --scope user',
    );
    expect(result.stdout).not.toContain('Removed');
  }, 30000);

  it('removes an existing user-scoped Claude plugin only after confirmation', async () => {
    const present = '[{"id":"sonarqube@claude-plugins-official","scope":"user"}]';
    stub('claude', [{ stdout: present }, { stdout: present }, {}, { stdout: '[]' }]);
    const session = harness.runInteractive('integrate claude');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    await session.decline('SonarQube plugin (currently installed)  Keep?');
    await session.accept('Proceed with removal?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(invocations()).toEqual([
      ['plugin', 'list', '--json'],
      ['plugin', 'list', '--json'],
      ['plugin', 'uninstall', 'sonarqube@claude-plugins-official', '--scope', 'user'],
      ['plugin', 'list', '--json'],
    ]);
    expect(result.stdout).toContain('Removed');
    expect(harness.userHome.exists('.claude.json')).toBe(true);
  }, 30000);

  it('preserves a user-scoped plugin when removal confirmation is declined', async () => {
    stub('claude', [
      { stdout: '[{"id":"sonarqube@claude-plugins-official","scope":"user"}]' },
      { stdout: '[{"id":"sonarqube@claude-plugins-official","scope":"user"}]' },
    ]);
    const session = harness.runInteractive('integrate claude');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    await session.decline('SonarQube plugin (currently installed)  Keep?');
    await session.decline('Proceed with removal?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(invocations()).toEqual([
      ['plugin', 'list', '--json'],
      ['plugin', 'list', '--json'],
    ]);
  }, 30000);

  it.each([
    ['[{"id":"sonarqube@one","scope":"user"},{"id":"sonarqube@two","scope":"user"}]', true],
    ['[{"id":"sonarqube@managed","scope":"managed"}]', true],
    ['unrecognized', false],
  ])(
    'does not remove an ambiguous or managed Claude installation: %s',
    async (output, installed) => {
      stub('claude', [{ stdout: output }]);
      const session = harness.runInteractive('integrate claude');
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      if (installed) {
        expect(result.stderr).toContain(
          'SonarQube plugin is installed but could not be identified for removal',
        );
        expect(result.stdout).not.toContain(
          'claude plugin install sonarqube@claude-plugins-official',
        );
      } else {
        expect(result.stderr).toContain('Could not check whether SonarQube plugin is installed');
        expect(result.stdout).toContain('claude plugin install sonarqube@claude-plugins-official');
      }
      expect(invocations()).toEqual([['plugin', 'list', '--json']]);
    },
    30000,
  );

  it.each([
    { stdout: 'opencode 1.19.6' },
    { stdout: 'unrecognized version output' },
    { stdout: 'opencode 2.4.3', exitCode: 1 },
  ])(
    'does not invoke the OpenCode plugin installer without a confirmed V2 CLI: %j',
    async (version) => {
      installRecordingStub(join(binDir, IS_WINDOWS ? 'opencode.exe' : 'opencode'), {
        invocationsFile: invocationFile,
        sequence: [version],
      });
      const result = await harness.run('integrate opencode --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(allInvocations()).toEqual([['--version']]);
      expect(result.stdout).toContain('Plugin setup remaining');
      expect(result.stderr).not.toContain('Could not check whether SonarQube plugin is available');
      expect(result.stdout).not.toContain('Installing SonarQube plugin');
    },
    30000,
  );

  it.each([
    'git:github.com/SonarSource/sonarqube-agent-plugins',
    'https://github.com/SonarSource/sonarqube-agent-plugins.git',
    'git@github.com:SonarSource/sonarqube-agent-plugins@v2.7.0 (filtered)',
  ])(
    'recognizes a Pi user package source: %s',
    async (source) => {
      stub('pi', [{ stdout: `User packages:\n  ${source}\n    /some/cache/path` }]);
      const result = await harness.run('integrate pi --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('SonarQube plugin already installed');
      expect(invocations()).toEqual([['list']]);
    },
    30000,
  );

  it.each([
    'User packages:\n  git:github.com/SonarSource/sonarqube-agent-plugins-fork',
    'Project packages:\n  git:github.com/SonarSource/sonarqube-agent-plugins',
  ])(
    'does not treat a different or project-only Pi package as global: %s',
    async (output) => {
      stub('pi', [
        { stdout: output },
        {},
        { stdout: 'User packages:\n  git:github.com/SonarSource/sonarqube-agent-plugins' },
      ]);
      const result = await harness.run('integrate pi --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(invocations()).toEqual([
        ['list'],
        ['install', 'git:github.com/SonarSource/sonarqube-agent-plugins'],
        ['list'],
      ]);
    },
    30000,
  );

  it('preserves an unfamiliar Pi package list', async () => {
    stub('pi', [{ stdout: 'unexpected output' }]);
    const result = await harness.run('integrate pi --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(invocations()).toEqual([['list']]);
    expect(result.stderr).toContain('Could not recognize the plugin list');
  }, 30000);

  it('does not confuse OpenCode hook plugins with the SonarQube skills plugin', async () => {
    stub('opencode', [
      {
        stdout:
          'ID  VERSION  SOURCE\nsonar-secrets  local  /home/test/.config/opencode/plugins/sonar-secrets.ts',
      },
      {},
      {
        stdout:
          'ID  VERSION  SOURCE\nsonarqube  2.7.0  github:SonarSource/sonarqube-agent-plugins#master',
      },
    ]);
    const result = await harness.run('integrate opencode --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(invocations()).toEqual([
      ['plugin', 'list'],
      ['plugin', 'add', 'github:SonarSource/sonarqube-agent-plugins#master'],
      ['plugin', 'list'],
    ]);
  }, 30000);

  it('keeps a recorded OpenCode plugin when its version cannot be determined', async () => {
    installRecordingStub(join(binDir, IS_WINDOWS ? 'opencode.exe' : 'opencode'), {
      invocationsFile: invocationFile,
      sequence: [
        { stdout: 'opencode v2.4.3' },
        {
          stdout:
            'ID  VERSION  SOURCE\nsonarqube  2.7.0  github:SonarSource/sonarqube-agent-plugins#master',
        },
      ],
    });
    await harness.run('integrate opencode --non-interactive');
    expect(findInstalledFeature(harness, 'opencode', 'agent-plugin', 'global')).toBeDefined();
    // The harness rewrites state before each command, so retain the recorded installation.
    harness.state().withRawState(harness.stateJsonFile.asText());
    // A separate invocations file restarts the reply sequence, so the version reply is served.
    const secondRun = harness.cliHome.file('opencode-second-run.jsonl');
    installRecordingStub(join(binDir, IS_WINDOWS ? 'opencode.exe' : 'opencode'), {
      invocationsFile: secondRun.path,
      sequence: [{ stdout: 'unrecognized version output' }],
    });

    const result = await harness.run('integrate opencode --non-interactive');

    expect(result.exitCode).toBe(0);
    const secondRunCalls = secondRun
      .asText()
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { argv: string[] }).argv);
    expect(secondRunCalls).toEqual([['--version']]);
    expect(findInstalledFeature(harness, 'opencode', 'agent-plugin', 'global')).toBeDefined();
  }, 30000);

  it('waits for a cold OpenCode plugin service before installing', async () => {
    const listed =
      'ID  VERSION  SOURCE\nsonarqube  7768a05  github:SonarSource/sonarqube-agent-plugins#master';
    stub('opencode', [
      { stdout: 'No plugins found' },
      { stdout: 'No plugins found' },
      { stdout: listed },
    ]);
    const result = await harness.run('integrate opencode --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('     SonarQube plugin already installed');
    expect(invocations()).toEqual([
      ['plugin', 'list'],
      ['plugin', 'list'],
      ['plugin', 'list'],
    ]);
  }, 30000);

  it('treats an already configured OpenCode plugin as installed', async () => {
    stub('opencode', [
      ...coldStartRetries('No plugins found'),
      { stdout: 'No plugins found' },
      {
        stdout:
          'Plugin "github:SonarSource/sonarqube-agent-plugins#master" is already configured in /home/test/.config/opencode/opencode.json',
      },
    ]);
    const result = await harness.run('integrate opencode --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('     SonarQube plugin already installed');
    expect(result.stderr).not.toContain('could not be verified');
    expect(invocations().at(-1)).toEqual([
      'plugin',
      'add',
      'github:SonarSource/sonarqube-agent-plugins#master',
    ]);
  }, 30000);

  it.each(['unknown output', 'ID  VERSION  SOURCE', 'ID  VERSION  SOURCE\nsonarqube'])(
    'preserves an unfamiliar OpenCode plugin list: %s',
    async (output) => {
      stub('opencode', [{ stdout: output }]);
      const result = await harness.run('integrate opencode --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(invocations()).toEqual([['plugin', 'list']]);
      expect(result.stderr.match(/SonarQube plugin could not be installed:/g)).toHaveLength(1);
      expect(result.stdout).toContain(
        'opencode plugin add github:SonarSource/sonarqube-agent-plugins#master',
      );
      expect(result.stdout).not.toContain('Setup complete!');
      expect(result.stderr).toContain('Setup completed with 1 issue');
      const installedIndex = result.stdout.indexOf('Installed');
      expect(installedIndex).toBeGreaterThanOrEqual(0);
      expect(result.stdout.indexOf('Not installed')).toBeGreaterThan(installedIndex);
    },
    30000,
  );

  describe('Codex', () => {
    const MARKETPLACES = ['plugin', 'marketplace', 'list', '--json'];
    const LIST_LOCAL = ['plugin', 'list', '--json', '--marketplace', 'sonar'];
    const ADD_OFFICIAL = ['plugin', 'add', 'sonarqube@openai-curated-remote'];
    const ADD_MARKETPLACE = ['plugin', 'marketplace', 'add', 'SonarSource/sonarqube-agent-plugins'];
    const ADD_LOCAL = ['plugin', 'add', 'sonarqube@sonar'];
    const marketplaces = (source?: string) => ({
      stdout: JSON.stringify({
        marketplaces: source
          ? [{ name: 'sonar', marketplaceSource: { sourceType: 'git', source } }]
          : [],
      }),
    });
    const OURS = 'git@github.com:SonarSource/sonarqube-agent-plugins.git';
    const LISTED = { stdout: '{"installed":[{"pluginId":"sonarqube@sonar"}]}' };
    const NOT_LISTED = { stdout: '{"installed":[]}' };
    const NOT_SIGNED_IN = {
      exitCode: 1,
      stderr: 'Error: chatgpt authentication required for remote plugin catalog',
    };

    it('installs from the official marketplace without listing the remote catalog', async () => {
      stub('codex', [marketplaces(), {}]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('     SonarQube plugin installed.');
      expect(result.stdout).toContain('Setup complete!');
      expect(invocations()).toEqual([MARKETPLACES, ADD_OFFICIAL]);
      expect(findInstalledFeature(harness, 'codex', 'agent-plugin', 'global')).toBeDefined();
      const config = harness.userHome.file('.codex', 'config.toml').asText();
      expect(config.match(/\[mcp_servers\.sonarqube\]/g)).toHaveLength(1);
    }, 30000);

    it('leaves a plugin installed from our marketplace alone', async () => {
      stub('codex', [marketplaces(OURS), LISTED]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('     SonarQube plugin already installed');
      expect(invocations()).toEqual([MARKETPLACES, LIST_LOCAL]);
    }, 30000);

    it('falls back to our marketplace when the official one fails', async () => {
      stub('codex', [marketplaces(), NOT_SIGNED_IN, {}, {}, LISTED]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('     SonarQube plugin installed.');
      expect(invocations()).toEqual([
        MARKETPLACES,
        ADD_OFFICIAL,
        ADD_MARKETPLACE,
        ADD_LOCAL,
        LIST_LOCAL,
      ]);
    }, 30000);

    it('reuses our registered marketplace for the fallback', async () => {
      stub('codex', [marketplaces(OURS), NOT_LISTED, NOT_SIGNED_IN, {}, LISTED]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('     SonarQube plugin installed.');
      expect(invocations()).toEqual([
        MARKETPLACES,
        LIST_LOCAL,
        ADD_OFFICIAL,
        ADD_LOCAL,
        LIST_LOCAL,
      ]);
    }, 30000);

    it('ignores a "sonar" marketplace from another source', async () => {
      stub('codex', [marketplaces('https://example.com/fork.git'), {}]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('     SonarQube plugin installed.');
      expect(invocations()).toEqual([MARKETPLACES, ADD_OFFICIAL]);
    }, 30000);

    it('does not fall back to a "sonar" marketplace from another source', async () => {
      stub('codex', [marketplaces('https://example.com/fork.git'), NOT_SIGNED_IN]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('the "sonar" marketplace is registered from another source');
      expect(result.stderr).toContain('codex plugin marketplace remove sonar');
      expect(invocations()).toEqual([MARKETPLACES, ADD_OFFICIAL]);
      expect(result.stdout).toContain('codex plugin add sonarqube@openai-curated-remote');
      expect(harness.stateJsonFile.asText()).not.toContain('agent-plugin');
    }, 30000);

    it('checks a "sonar" marketplace without a reported source before adding the official copy', async () => {
      stub('codex', [{ stdout: '{"marketplaces":[{"name":"sonar"}]}' }, LISTED]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('     SonarQube plugin already installed');
      expect(invocations()).toEqual([MARKETPLACES, LIST_LOCAL]);
    }, 30000);

    it('does not fall back to a "sonar" marketplace without a reported source', async () => {
      stub('codex', [{ stdout: '{"marketplaces":[{"name":"sonar"}]}' }, NOT_LISTED, NOT_SIGNED_IN]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('the "sonar" marketplace has no recognizable source');
      expect(invocations()).toEqual([MARKETPLACES, LIST_LOCAL, ADD_OFFICIAL]);
    }, 30000);

    it('recognizes our marketplace with a trailing slash in its URL', async () => {
      stub('codex', [
        marketplaces('https://github.com/SonarSource/sonarqube-agent-plugins/'),
        LISTED,
      ]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.stdout).toContain('     SonarQube plugin already installed');
    }, 30000);

    function withOfficialCopyCached(): void {
      harness.userHome.writeFile(
        '.codex/plugins/cache/openai-curated-remote/sonarqube/2.7.0/plugin.json',
        '{"name":"sonarqube"}',
      );
    }

    it('reports an official copy as already installed', async () => {
      withOfficialCopyCached();
      stub('codex', [marketplaces(), {}]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('     SonarQube plugin already installed');
      expect(result.stdout).not.toContain('SonarQube plugin installed.');
      expect(invocations()).toEqual([MARKETPLACES, ADD_OFFICIAL]);
    }, 30000);

    it('does not add a second copy when the official one is installed but unreachable', async () => {
      withOfficialCopyCached();
      stub('codex', [marketplaces(), NOT_SIGNED_IN]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('so a second copy was not added');
      expect(invocations()).toEqual([MARKETPLACES, ADD_OFFICIAL]);
    }, 30000);

    it('reports an unverified fallback install', async () => {
      stub('codex', [marketplaces(), NOT_SIGNED_IN, {}, {}, NOT_LISTED]);
      const result = await harness.run('integrate codex --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('Installation could not be verified');
      expect(harness.stateJsonFile.asText()).not.toContain('agent-plugin');
    }, 30000);

    it('installs the plugin when Customize accepts it', async () => {
      // Customize first checks for an installed copy it could offer to remove.
      stub('codex', [marketplaces(), NOT_LISTED, marketplaces(), {}]);
      const session = harness.runInteractive('integrate codex');
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      await session.accept('Install SonarQube plugin?');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      expect(invocations()).toEqual([
        MARKETPLACES,
        ['plugin', 'list', '--json', '--marketplace', 'openai-curated-remote'],
        MARKETPLACES,
        ADD_OFFICIAL,
      ]);
    }, 30000);
  });

  it('installs globally when Claude only lists another project installation', async () => {
    stub('claude', [
      { stdout: '[{"id":"sonarqube@sonar","scope":"project"}]' },
      {},
      { stdout: '[{"id":"sonarqube@sonar","scope":"user"}]' },
    ]);
    const result = await harness.run('integrate claude --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('SonarQube plugin installed.');
  }, 30000);

  it('installs Devin when its recognized list contains other plugins only', async () => {
    stub('devin', [
      { stdout: 'Installed plugins\n\n  • other-plugin v1.0.0' },
      {},
      { stdout: 'Installed plugins\n\n  • other-plugin v1.0.0\n  • sonarqube v2.7.0' },
    ]);
    const result = await harness.run('integrate devin --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('SonarQube plugin installed.');
    expect(invocations()).toEqual([
      ['plugins', 'list'],
      ['plugins', 'install', '--local', '--yes', 'SonarSource/sonarqube-agent-plugins'],
      ['plugins', 'list'],
    ]);
  }, 30000);

  it('preserves an unfamiliar Devin list instead of assuming the plugin is absent', async () => {
    stub('devin', [{ stdout: 'Unexpected list format' }]);
    const result = await harness.run('integrate devin --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Could not recognize the plugin list');
    expect(invocations()).toHaveLength(1);
  }, 30000);

  it.each([
    { label: 'outdated CLI', sequence: [{ exitCode: 1, stderr: 'unknown command plugin' }] },
    { label: 'unrecognized output', sequence: [{ stdout: '{"plugins":[]}' }] },
    { label: 'malformed JSON', sequence: [{ stdout: 'not json' }] },
    {
      label: 'installer requiring confirmation',
      sequence: [{ stdout: '[]' }, { exitCode: 1, stderr: 'confirmation required' }],
    },
    {
      label: 'cancelled installer exiting zero',
      sequence: [{ stdout: '[]' }, {}, { stdout: '[]' }],
    },
  ])(
    'continues integration for $label',
    async ({ sequence }) => {
      stub('claude', sequence);
      const result = await harness.run('integrate claude --non-interactive');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('Setup complete!');
      expect(result.stderr).toContain('Setup completed with 1 issue');
      expect(result.stdout).not.toContain('SonarQube plugin installed.');
      expect(
        result.stdout.slice(
          result.stdout.lastIndexOf('Installed'),
          result.stdout.indexOf('Not installed'),
        ),
      ).not.toContain('SonarQube plugin');
      expect(harness.stateJsonFile.asText()).not.toContain('agent-plugin');
      expect(result.stdout).toContain('install the plugin manually:');
      expect(result.stdout).toContain(
        'claude plugin install sonarqube@claude-plugins-official --scope user',
      );
      expect(result.stderr.match(/SonarQube plugin could not be installed:/g)).toHaveLength(1);
      expect(result.stderr).not.toContain('Install manually:');
      expect(result.stderr).not.toContain('SonarQube plugin setup was skipped');
      expect(result.stdout.indexOf('Not installed')).toBeGreaterThan(
        result.stdout.indexOf('Installed'),
      );
      expect(result.stdout.indexOf('install the plugin manually:')).toBeGreaterThan(
        result.stdout.indexOf('Not installed'),
      );
    },
    30000,
  );

  it('continues when the agent CLI is missing', async () => {
    harness.withExtraEnv({ PATH: binDir });
    const result = await harness.run('integrate claude --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("'claude' command not found on PATH.");
  }, 30000);

  it('leaves Devin manual installation commands at the end of setup', async () => {
    harness.withExtraEnv({ PATH: binDir });
    const result = await harness.run('integrate devin --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stderr.match(/SonarQube plugin could not be installed:/g)).toHaveLength(1);
    const remaining = result.stdout.indexOf('Not installed');
    expect(result.stdout).not.toContain('Setup complete!');
    expect(result.stderr).toContain('Setup completed with 1 issue');
    expect(remaining).toBeGreaterThan(result.stdout.indexOf('Installed'));
    expect(result.stdout.slice(0, remaining)).not.toContain('devin plugins install');
    expect(result.stdout.slice(remaining)).toContain("'devin' command not found on PATH.");
    expect(result.stdout.slice(remaining)).toContain(
      '→ Add the devin CLI to your PATH, then re-run: sonar integrate devin',
    );
    expect(result.stdout.slice(remaining)).toContain(
      'devin plugins install --local --yes SonarSource/sonarqube-agent-plugins',
    );
    expect(result.stderr).toMatch(/Setup completed with 1 issue · \d+ of \d+ components installed/);
    expect(result.stdout).toContain('See it in action');
    expect(result.stderr).not.toContain('devin plugins install');
  }, 30000);

  it('bounds a stuck plugin check', async () => {
    stub('claude', [{ delayMs: 20000 }]);
    const result = await harness.run('integrate claude --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('"claude plugin list --json" timed out after 10s.');
    expect(result.stderr.match(/SonarQube plugin could not be installed:/g)).toHaveLength(1);
    expect(result.stdout).toContain('install the plugin manually:');
    expect(invocations()).toHaveLength(1);
  }, 30000);

  it('prints Grok Build installation instructions', async () => {
    const result = await harness.run('integrate grok-build --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('In Grok Build, run:');
    expect(result.stdout).toContain('/add-plugin sonarqube');
  }, 30000);
});
