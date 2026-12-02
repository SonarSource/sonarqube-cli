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

// The compiled CLI pins no plugin bundle until the first release, so these cases inject the
// agent process runner and the bundle step. Integration coverage follows once a version is pinned.

import { beforeEach, describe, expect, it } from 'bun:test';

import { ensureAgentPlugin } from '@/commands/integrate/_common/agent-plugin.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import type { AgentPluginsBundle } from '@/core/host/install/agent-plugins.ts';
import type { SpawnResult } from '@/core/process/process.ts';

import { FakeConsole } from '../../../../_common/fake-console.ts';

const MARKETPLACE_ROOT = '/home/user/.sonar/sonarqube-cli/agent-plugins';
const BUNDLE: AgentPluginsBundle = {
  version: '2.8.0.42',
  releaseVersion: '2.8.0',
  marketplaceRoot: MARKETPLACE_ROOT,
  pluginDir: `${MARKETPLACE_ROOT}/sonarqube`,
  freshlyInstalled: true,
};

type Installed = { source: 'none' } | { source: 'other' } | { source: 'cli'; version: string };

interface AgentState {
  installed: Installed;
  marketplaceRegistered: boolean;
  bundleStaged: boolean;
}

interface AgentModel {
  id: string;
  list: (state: AgentState, args: string[]) => string;
  /** Applies an install or update command's effect. */
  apply: (state: AgentState, args: string[]) => void;
}

const ok = (stdout = ''): SpawnResult => ({ exitCode: 0, stdout, stderr: '' });

function cliVersion(state: AgentState): string | undefined {
  return state.installed.source === 'cli' ? state.installed.version : undefined;
}

const CLAUDE: AgentModel = {
  id: 'claude-code',
  list: (state) => {
    if (state.installed.source === 'other') {
      return JSON.stringify([
        { id: 'sonarqube@claude-plugins-official', scope: 'user', version: '2.7.0' },
      ]);
    }
    const version = cliVersion(state);
    return JSON.stringify(
      version ? [{ id: 'sonarqube@sonarqube-cli', scope: 'user', version }] : [],
    );
  },
  apply: (state, args) => {
    if (args[0] === 'plugin' && (args[1] === 'install' || args[1] === 'update')) {
      state.installed = { source: 'cli', version: BUNDLE.releaseVersion };
    }
  },
};

const CODEX: AgentModel = {
  id: 'codex',
  list: (state, args) => {
    const marketplace = args.at(-1);
    if (state.installed.source === 'other' && marketplace === 'sonar') {
      return JSON.stringify({ installed: [{ pluginId: 'sonarqube@sonar', version: '2.7.0' }] });
    }
    const version = cliVersion(state);
    return JSON.stringify({
      installed:
        version && marketplace === 'sonarqube-cli'
          ? [{ pluginId: 'sonarqube@sonarqube-cli', version }]
          : [],
    });
  },
  apply: (state, args) => {
    if (args[0] === 'plugin' && args[1] === 'add') {
      state.installed = { source: 'cli', version: BUNDLE.releaseVersion };
    }
  },
};

const COPILOT: AgentModel = {
  id: 'copilot-cli',
  list: (state, args) => {
    if (args.join(' ') === 'plugin marketplace list --json') {
      return JSON.stringify(state.marketplaceRegistered ? [{ name: 'sonarqube-cli' }] : []);
    }
    if (state.installed.source === 'other') {
      return JSON.stringify([
        {
          name: 'sonarqube',
          marketplace: 'awesome-copilot',
          source: 'installed',
          version: '2.7.0',
        },
      ]);
    }
    const version = cliVersion(state);
    // Copilot reads the staged folder in place, so it reports the staged version.
    const live = state.bundleStaged ? BUNDLE.releaseVersion : version;
    return JSON.stringify(
      version
        ? [{ name: 'sonarqube', marketplace: 'sonarqube-cli', source: 'live', version: live }]
        : [],
    );
  },
  apply: (state, args) => {
    if (args.join(' ') === `plugin marketplace add ${MARKETPLACE_ROOT}`) {
      if (state.marketplaceRegistered) throw new Error('Copilot refuses a second registration');
      state.marketplaceRegistered = true;
    }
    if (args[0] === 'plugin' && args[1] === 'install') {
      state.installed = { source: 'cli', version: BUNDLE.releaseVersion };
    }
  },
};

describe('ensureAgentPlugin with the pinned bundle', () => {
  let console: FakeConsole;
  let state: AgentState;
  let invocations: string[][];
  let bundleCalls: number;

  beforeEach(() => {
    console = new FakeConsole();
    state = { installed: { source: 'none' }, marketplaceRegistered: false, bundleStaged: false };
    invocations = [];
    bundleCalls = 0;
  });

  function runner(agent: AgentModel) {
    return (args: string[]): Promise<SpawnResult> => {
      invocations.push(args);
      if (args.includes('list')) return Promise.resolve(ok(agent.list(state, args)));
      agent.apply(state, args);
      return Promise.resolve(ok());
    };
  }

  function ensureBundle(): Promise<AgentPluginsBundle> {
    bundleCalls++;
    state.bundleStaged = true;
    return Promise.resolve(BUNDLE);
  }

  function changes(): string[][] {
    return invocations.filter((args) => !args.includes('list'));
  }

  function text(): string {
    return console.calls.map((call) => String(call.args[0])).join('\n');
  }

  it.each([
    [
      CLAUDE,
      [
        ['plugin', 'marketplace', 'add', MARKETPLACE_ROOT],
        ['plugin', 'install', 'sonarqube@sonarqube-cli', '--scope', 'user'],
      ],
    ],
    [
      CODEX,
      [
        ['plugin', 'marketplace', 'add', MARKETPLACE_ROOT],
        ['plugin', 'add', 'sonarqube@sonarqube-cli'],
      ],
    ],
    [
      COPILOT,
      [
        ['plugin', 'marketplace', 'add', MARKETPLACE_ROOT],
        ['plugin', 'install', 'sonarqube@sonarqube-cli'],
      ],
    ],
  ])('installs the pinned bundle for $id when no plugin is installed', async (agent, expected) => {
    const result = await ensureAgentPlugin(agent.id, '/home/user', console, {
      run: runner(agent),
      ensureBundle,
    });

    expect(result).toBe(true);
    expect(changes()).toEqual(expected);
    expect(text()).toContain('SonarQube plugin installed.');
  });

  it.each([CLAUDE, CODEX, COPILOT])(
    'leaves a copy from another source to $id without staging the bundle',
    async (agent) => {
      state.installed = { source: 'other' };

      const result = await ensureAgentPlugin(agent.id, '/home/user', console, {
        run: runner(agent),
        ensureBundle,
      });

      expect(result).toBe(true);
      expect(bundleCalls).toBe(0);
      expect(changes()).toEqual([]);
      expect(text()).toContain('already installed from another source');
    },
  );

  it.each([CLAUDE, CODEX, COPILOT])(
    'keeps an up-to-date CLI copy for $id unchanged',
    async (agent) => {
      state.installed = { source: 'cli', version: BUNDLE.releaseVersion };

      const result = await ensureAgentPlugin(agent.id, '/home/user', console, {
        run: runner(agent),
        ensureBundle,
      });

      expect(result).toBe(true);
      expect(changes()).toEqual([]);
      expect(text()).toContain('SonarQube plugin already installed');
    },
  );

  it.each([
    [
      CLAUDE,
      [
        ['plugin', 'marketplace', 'update', 'sonarqube-cli'],
        ['plugin', 'update', 'sonarqube@sonarqube-cli', '--scope', 'user'],
      ],
    ],
    [CODEX, [['plugin', 'add', 'sonarqube@sonarqube-cli']]],
    [COPILOT, []],
  ])('moves an older CLI copy for $id to the pinned version', async (agent, expected) => {
    state.installed = { source: 'cli', version: '2.7.0' };
    state.marketplaceRegistered = true;

    const result = await ensureAgentPlugin(agent.id, '/home/user', console, {
      run: runner(agent),
      ensureBundle,
    });

    expect(result).toBe(true);
    expect(changes()).toEqual(expected);
    if (expected.length > 0) expect(text()).toContain('SonarQube plugin updated to 2.8.0.');
  });

  it('does not register the Copilot marketplace twice', async () => {
    state.marketplaceRegistered = true;

    const result = await ensureAgentPlugin('copilot-cli', '/home/user', console, {
      run: runner(COPILOT),
      ensureBundle,
    });

    expect(result).toBe(true);
    expect(changes()).toEqual([['plugin', 'install', 'sonarqube@sonarqube-cli']]);
  });

  it('reports a bundle failure without running the agent installer', async () => {
    const result = await ensureAgentPlugin('claude-code', '/home/user', console, {
      run: runner(CLAUDE),
      ensureBundle: () =>
        Promise.reject(new CommandFailedError('Could not download SonarQube plugin 2.8.0.42.')),
    });

    expect(result).toBe('Could not download SonarQube plugin 2.8.0.42.');
    expect(changes()).toEqual([]);
    expect(console.findCall('warn', 'Could not download SonarQube plugin')).toBeDefined();
  });

  it('reports which agent command failed', async () => {
    const failing = (args: string[]): Promise<SpawnResult> => {
      invocations.push(args);
      if (args.includes('list')) return Promise.resolve(ok(CLAUDE.list(state, args)));
      return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'denied' });
    };

    const result = await ensureAgentPlugin('claude-code', '/home/user', console, {
      run: failing,
      ensureBundle,
    });

    expect(result).toBe(
      `claude could not install the plugin. Run \`claude plugin marketplace add ${MARKETPLACE_ROOT}\` to see the agent's error.`,
    );
  });

  it('does not claim success when the agent still lists no CLI copy', async () => {
    const silent = (args: string[]): Promise<SpawnResult> => {
      invocations.push(args);
      return Promise.resolve(ok(args.includes('list') ? '[]' : ''));
    };

    const result = await ensureAgentPlugin('claude-code', '/home/user', console, {
      run: silent,
      ensureBundle,
    });

    expect(result).toBe(
      'Installation could not be verified; the installer may require confirmation.',
    );
  });
});
