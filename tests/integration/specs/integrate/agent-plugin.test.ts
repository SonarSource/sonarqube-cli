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

import { TestHarness } from '../../harness';
import { IS_WINDOWS } from '../../harness/platform.ts';
import { installRecordingStub, type StubResponse } from '../../harness/recording-stub.ts';
import { chooseCustomize } from './integrate-test-helpers.ts';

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
    commands: [['plugin', 'install', 'SonarSource/sonarqube-agent-plugins']],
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

// These agents install the CLI's pinned bundle; until a version is pinned they report that instead.
const BUNDLE_AGENTS = new Set(['claude', 'codex', 'copilot']);
const CODEX_EMPTY = '{"installed":[]}';
const codexList = (marketplace: string) => [
  'plugin',
  'list',
  '--json',
  '--marketplace',
  marketplace,
];
const CODEX_CLI_LIST = codexList('sonarqube-cli');
const CODEX_LOCAL_LIST = codexList('sonar');
const CODEX_REMOTE_LIST = codexList('openai-curated-remote');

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
    if (!BUNDLE_AGENTS.has(agent)) {
      it(`${agent} installs and verifies its missing plugin`, async () => {
        stub(binary, [
          { stdout: empty },
          ...(agent === 'codex' ? [{ stdout: empty }, { stdout: '{"marketplaces":[]}' }] : []),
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
        expect(harness.stateJsonFile.asText()).not.toContain('agent-plugin');
        expect(invocations().slice(agent === 'codex' ? 3 : 1, -1)).toEqual(commands);
        expect(invocations().at(-1)).toEqual(invocations()[0]);
        const mcp = harness.userHome.file(agent === 'codex' ? '.codex/config.toml' : '.unused');
        if (agent === 'codex') {
          expect(mcp.asText().match(/\[mcp_servers\.sonarqube\]/g)).toHaveLength(1);
        }
      }, 30000);
    }

    it(`${agent} lets Customize skip a missing plugin without installing it`, async () => {
      stub(binary, [
        { stdout: empty },
        ...(agent === 'codex' ? [{ stdout: empty }, { stdout: empty }] : []),
      ]);
      const session = harness.runInteractive(`integrate ${agent}`);
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      await session.waitText('Install SonarQube plugin?');
      expect(invocations()).toHaveLength(agent === 'codex' ? 3 : 1);
      session.write('n');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      expect(invocations()).toHaveLength(agent === 'codex' ? 3 : 1);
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

    if (!BUNDLE_AGENTS.has(agent)) {
      it(`${agent} installs the plugin when Customize accepts it`, async () => {
        stub(binary, [
          { stdout: empty },
          { stdout: empty },
          ...(agent === 'codex'
            ? [{ stdout: empty }, { stdout: empty }, { stdout: '{"marketplaces":[]}' }]
            : []),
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
        expect(invocations().slice(agent === 'codex' ? 5 : 2, -1)).toEqual(commands);
      }, 30000);
    }

    it(`${agent} leaves an existing plugin alone`, async () => {
      stub(binary, [{ stdout: installed }]);
      const result = await harness.run(`integrate ${agent} --non-interactive`);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('     SonarQube plugin already installed');
      expect(result.stdout).not.toMatch(/ℹ\s+SonarQube plugin/);
      expect(invocations()).toHaveLength(1);
    }, 30000);
  }

  it.each([
    {
      agent: 'codex',
      binary: 'codex',
      present: '{"installed":[{"pluginId":"sonarqube@sonar"}]}',
      empty: '{"installed":[]}',
      remove: ['plugin', 'remove', 'sonarqube@sonar'],
    },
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
      stub(
        binary,
        agent === 'codex'
          ? [
              { stdout: empty },
              { stdout: present },
              { stdout: empty },
              { stdout: empty },
              { stdout: present },
              { stdout: empty },
              {},
              { stdout: empty },
              { stdout: empty },
              { stdout: empty },
            ]
          : [{ stdout: present }, { stdout: present }, {}, { stdout: empty }],
      );
      const session = harness.runInteractive(`integrate ${agent}`);
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      await session.decline('SonarQube plugin (currently installed)  Keep?');
      await session.accept('Proceed with removal?');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      if (agent === 'codex') {
        const inspection = [CODEX_CLI_LIST, CODEX_LOCAL_LIST, CODEX_REMOTE_LIST];
        expect(invocations()).toEqual([...inspection, ...inspection, [...remove], ...inspection]);
      } else {
        expect(invocations().slice(1, -1)).toEqual([invocations()[0], [...remove]]);
        expect(invocations().at(-1)).toEqual(invocations()[0]);
      }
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

  it('bounds a slow Codex Customize check and leaves the plugin unchanged', async () => {
    stub('codex', [{ stdout: '{"installed":[]}', delayMs: 8000 }]);
    const session = harness.runInteractive('integrate codex');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      'codex plugin check timed out; SonarQube plugin was left unchanged.',
    );
    expect(result.stdout).not.toContain('SonarQube plugin (currently installed)  Keep?');
    expect(invocations()).toEqual([CODEX_CLI_LIST]);
  }, 30000);

  it('explains that a default-installed Codex plugin cannot be removed', async () => {
    stub('codex', [
      { stdout: CODEX_EMPTY },
      { stdout: CODEX_EMPTY },
      {
        stdout:
          '{"installed":[{"pluginId":"sonarqube@openai-curated-remote","installPolicy":"INSTALLED_BY_DEFAULT"}]}',
      },
    ]);
    const session = harness.runInteractive('integrate codex');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      'SonarQube plugin is installed by default in Codex and cannot be uninstalled',
    );
    expect(result.stdout).not.toContain('SonarQube plugin (currently installed)  Keep?');
    expect(invocations()).toEqual([CODEX_CLI_LIST, CODEX_LOCAL_LIST, CODEX_REMOTE_LIST]);
  }, 30000);

  it('removes a user-installed Codex remote plugin when the local marketplace is empty', async () => {
    const empty = '{"installed":[]}';
    const remote =
      '{"installed":[{"pluginId":"sonarqube@openai-curated-remote","installPolicy":"AVAILABLE"}]}';
    stub('codex', [
      { stdout: empty },
      { stdout: empty },
      { stdout: remote },
      { stdout: empty },
      { stdout: empty },
      { stdout: remote },
      {},
      { stdout: empty },
      { stdout: empty },
      { stdout: empty },
    ]);
    const session = harness.runInteractive('integrate codex');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    await session.decline('SonarQube plugin (currently installed)  Keep?');
    await session.accept('Proceed with removal?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(invocations()).toContainEqual(['plugin', 'remove', 'sonarqube@openai-curated-remote']);
    expect(invocations().filter((args) => args[1] === 'list')).toHaveLength(9);
    expect(
      invocations()
        .filter((args) => args[1] === 'list')
        .every((args) => args.includes('--marketplace')),
    ).toBe(true);
  }, 30000);

  it('allows a slow Codex remote check after confirming removal', async () => {
    const empty = '{"installed":[]}';
    const local = '{"installed":[{"pluginId":"sonarqube@sonar"}]}';
    stub('codex', [
      { stdout: empty },
      { stdout: local },
      { stdout: empty },
      { stdout: empty },
      { stdout: local },
      { stdout: empty, delayMs: 5500 },
      {},
      { stdout: empty },
      { stdout: empty },
      { stdout: empty, delayMs: 5500 },
    ]);
    const session = harness.runInteractive('integrate codex');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    await session.decline('SonarQube plugin (currently installed)  Keep?');
    await session.accept('Proceed with removal?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(invocations()).toContainEqual(['plugin', 'remove', 'sonarqube@sonar']);
    expect(result.stderr).not.toContain('Plugin removal could not be verified');
  }, 30000);

  it('keeps both Codex copies untouched when both marketplaces contain SonarQube', async () => {
    stub('codex', [
      { stdout: CODEX_EMPTY },
      { stdout: '{"installed":[{"pluginId":"sonarqube@sonar"}]}' },
      {
        stdout:
          '{"installed":[{"pluginId":"sonarqube@openai-curated-remote","installPolicy":"INSTALLED_BY_DEFAULT"}]}',
      },
    ]);
    const session = harness.runInteractive('integrate codex');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      'SonarQube plugin is installed but could not be identified for removal',
    );
    expect(result.stdout).not.toContain('codex plugin add sonarqube@sonar');
    expect(invocations()).toHaveLength(3);
    expect(invocations().every((args) => args[1] !== 'remove')).toBe(true);
  }, 30000);

  it('does not remove the local Codex plugin when the remote marketplace check fails', async () => {
    stub('codex', [
      { stdout: CODEX_EMPTY },
      { stdout: '{"installed":[{"pluginId":"sonarqube@sonar"}]}' },
      { exitCode: 1 },
    ]);
    const session = harness.runInteractive('integrate codex');
    await chooseCustomize(session);
    await session.accept('Install secrets detection?');
    await session.accept('Install MCP server?');
    const result = await session.waitFinish();
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Could not check whether SonarQube plugin is installed');
    expect(result.stdout).toContain('codex plugin add sonarqube@sonar');
    expect(invocations()).toHaveLength(3);
    expect(invocations().every((args) => args[1] !== 'remove')).toBe(true);
  }, 30000);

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

  it('checks a local Codex installation without requesting the remote catalog', async () => {
    stub('codex', [
      { stdout: CODEX_EMPTY },
      { stdout: '{"installed":[{"pluginId":"sonarqube@sonar"}]}' },
    ]);
    const result = await harness.run('integrate codex --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('SonarQube plugin already installed from another source');
    expect(invocations()).toEqual([CODEX_CLI_LIST, CODEX_LOCAL_LIST]);
  }, 30000);

  it('allows the Codex remote catalog check to take longer than the local probe deadline', async () => {
    stub('codex', [
      { stdout: CODEX_EMPTY },
      { stdout: CODEX_EMPTY },
      { stdout: '{"installed":[{"pluginId":"sonarqube@openai-curated-remote"}]}', delayMs: 11000 },
    ]);
    const result = await harness.run('integrate codex --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('SonarQube plugin already installed');
    expect(result.stderr).not.toContain('timed out');
    expect(invocations()).toEqual([CODEX_CLI_LIST, CODEX_LOCAL_LIST, CODEX_REMOTE_LIST]);
  }, 30000);

  it('does not install a duplicate when the Codex remote catalog is unavailable', async () => {
    stub('codex', [
      { stdout: CODEX_EMPTY },
      { stdout: CODEX_EMPTY },
      {
        stdout: CODEX_EMPTY,
        stderr: 'Warning: failed to list remote marketplace plugins: network unavailable',
      },
    ]);
    const result = await harness.run('integrate codex --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(invocations()).toHaveLength(3);
    expect(result.stderr.match(/SonarQube plugin could not be installed:/g)).toHaveLength(1);
    expect(result.stdout).toContain(
      'codex plugin marketplace add SonarSource/sonarqube-agent-plugins',
    );
    expect(result.stdout).toContain('codex plugin add sonarqube@sonar');
    expect(result.stderr).not.toContain('Install manually:');
    expect(result.stderr).not.toContain('SonarQube plugin setup was skipped');
  }, 30000);

  it('treats a Claude project installation as missing at user scope', async () => {
    stub('claude', [{ stdout: '[{"id":"sonarqube@sonar","scope":"project"}]' }]);
    const result = await harness.run('integrate claude --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('SonarQube plugin already installed');
    expect(result.stderr).toContain('no SonarQube plugin pinned');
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

  it.each([
    { agent: 'claude', binary: 'claude', empty: ['[]'] },
    { agent: 'codex', binary: 'codex', empty: [CODEX_EMPTY, CODEX_EMPTY, CODEX_EMPTY] },
    { agent: 'copilot', binary: 'copilot', empty: ['[]'] },
  ])(
    '$agent reports that this CLI build pins no plugin and installs nothing',
    async ({ agent, binary, empty }) => {
      stub(
        binary,
        empty.map((stdout) => ({ stdout })),
      );
      const result = await harness.run(`integrate ${agent} --non-interactive`);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(
        'SonarQube plugin could not be installed: This build of the SonarQube CLI has no SonarQube plugin pinned.',
      );
      expect(invocations().every((args) => args.includes('list'))).toBe(true);
      expect(harness.userHome.exists('.sonar', 'sonarqube-cli', 'agent-plugins')).toBe(false);
    },
    30000,
  );

  it.each([
    {
      agent: 'claude',
      binary: 'claude',
      present: [{ stdout: '[{"id":"sonarqube@sonarqube-cli","scope":"user","version":"2.8.0"}]' }],
      empty: [{ stdout: '[]' }],
      remove: [
        ['plugin', 'uninstall', 'sonarqube@sonarqube-cli', '--scope', 'user'],
        ['plugin', 'marketplace', 'remove', 'sonarqube-cli'],
      ],
    },
    {
      agent: 'codex',
      binary: 'codex',
      present: [
        { stdout: '{"installed":[{"pluginId":"sonarqube@sonarqube-cli","version":"2.8.0"}]}' },
        { stdout: CODEX_EMPTY },
        { stdout: CODEX_EMPTY },
      ],
      empty: [{ stdout: CODEX_EMPTY }, { stdout: CODEX_EMPTY }, { stdout: CODEX_EMPTY }],
      remove: [
        ['plugin', 'remove', 'sonarqube@sonarqube-cli'],
        ['plugin', 'marketplace', 'remove', 'sonarqube-cli'],
      ],
    },
    {
      agent: 'copilot',
      binary: 'copilot',
      present: [
        {
          stdout:
            '[{"name":"sonarqube","marketplace":"sonarqube-cli","source":"live","version":"2.8.0"}]',
        },
      ],
      empty: [{ stdout: '[]' }],
      remove: [
        ['plugin', 'uninstall', 'sonarqube@sonarqube-cli'],
        ['plugin', 'marketplace', 'remove', 'sonarqube-cli'],
      ],
    },
  ])(
    'removes the CLI-installed $agent plugin and its marketplace after confirmation',
    async ({ agent, binary, present, empty, remove }) => {
      stub(binary, [...present, ...present, ...remove.map(() => ({})), ...empty]);
      const session = harness.runInteractive(`integrate ${agent}`);
      await chooseCustomize(session);
      await session.accept('Install secrets detection?');
      await session.accept('Install MCP server?');
      await session.decline('SonarQube plugin (currently installed)  Keep?');
      await session.accept('Proceed with removal?');
      const result = await session.waitFinish();
      expect(result.exitCode).toBe(0);
      expect(invocations().filter((args) => !args.includes('list'))).toEqual(
        remove.map((args) => [...args]),
      );
      expect(result.stdout).toContain('Removed');
    },
    30000,
  );

  it('prints Cursor installation instructions', async () => {
    const result = await harness.run('integrate cursor --non-interactive');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('/add-plugin sonarqube');
  }, 30000);
});
