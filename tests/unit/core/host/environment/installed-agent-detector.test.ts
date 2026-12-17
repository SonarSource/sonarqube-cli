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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { resolveDevinConfigDir } from '@/core/host/environment/devin-config-dir.ts';
import {
  agentDisplayName,
  detectInstalledAgents,
  SUPPORTED_AGENT_IDS,
} from '@/core/host/environment/installed-agent-detector.ts';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sonar-agent-detect-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

// Keeps the Windows Devin marker under the temp home instead of the real %APPDATA%.
function hermeticEnv(): NodeJS.ProcessEnv {
  return { APPDATA: join(home, 'AppData', 'Roaming') };
}

describe('detectInstalledAgents', () => {
  it('detects relocated Claude and Pi without checking their default directories', () => {
    const env = {
      CLAUDE_CONFIG_DIR: join(home, 'custom claude'),
      PI_CODING_AGENT_DIR: join(home, 'custom pi'),
    };
    mkdirSync(join(home, '.claude'));
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    expect(detectInstalledAgents(home, env)).toEqual([]);
    mkdirSync(env.CLAUDE_CONFIG_DIR);
    mkdirSync(env.PI_CODING_AGENT_DIR);
    expect(detectInstalledAgents(home, env)).toEqual(['claude', 'pi']);
  });

  it('detects relocated Codex via CODEX_HOME without checking ~/.codex', () => {
    const env = {
      ...hermeticEnv(),
      CODEX_HOME: join(home, 'custom codex'),
    };
    mkdirSync(join(home, '.codex'));
    expect(detectInstalledAgents(home, env)).toEqual([]);
    mkdirSync(env.CODEX_HOME);
    expect(detectInstalledAgents(home, env)).toEqual(['codex']);
  });

  it('falls back to ~/.codex when CODEX_HOME is empty or whitespace', () => {
    mkdirSync(join(home, '.codex'));
    expect(detectInstalledAgents(home, { ...hermeticEnv(), CODEX_HOME: '   ' })).toEqual(['codex']);
  });

  it('detects relocated Copilot via COPILOT_HOME without checking ~/.copilot', () => {
    const env = {
      ...hermeticEnv(),
      COPILOT_HOME: join(home, 'custom copilot'),
    };
    mkdirSync(join(home, '.copilot'));
    expect(detectInstalledAgents(home, env)).toEqual([]);
    mkdirSync(env.COPILOT_HOME);
    expect(detectInstalledAgents(home, env)).toEqual(['copilot']);
  });

  it('falls back to ~/.copilot when COPILOT_HOME is empty or whitespace', () => {
    mkdirSync(join(home, '.copilot'));
    expect(detectInstalledAgents(home, { ...hermeticEnv(), COPILOT_HOME: '   ' })).toEqual([
      'copilot',
    ]);
  });

  it('detects relocated OpenCode via OPENCODE_CONFIG_DIR without checking ~/.config/opencode', () => {
    const env = {
      ...hermeticEnv(),
      OPENCODE_CONFIG_DIR: join(home, 'custom opencode'),
    };
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
    expect(detectInstalledAgents(home, env)).toEqual([]);
    mkdirSync(env.OPENCODE_CONFIG_DIR);
    expect(detectInstalledAgents(home, env)).toEqual(['opencode']);
  });

  it('detects OpenCode from OPENCODE_CONFIG file even when config dir does not exist', () => {
    const configFile = join(home, 'custom-opencode.json');
    const env = {
      ...hermeticEnv(),
      OPENCODE_CONFIG_DIR: join(home, 'missing opencode'),
      OPENCODE_CONFIG: configFile,
    };
    expect(detectInstalledAgents(home, env)).toEqual([]);
    writeFileSync(configFile, '{}');
    expect(detectInstalledAgents(home, env)).toEqual(['opencode']);
  });

  it('falls back to ~/.config/opencode when OpenCode overrides are empty or whitespace', () => {
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
    expect(
      detectInstalledAgents(home, {
        ...hermeticEnv(),
        OPENCODE_CONFIG_DIR: '  ',
        OPENCODE_CONFIG: '',
      }),
    ).toEqual(['opencode']);
  });

  it('detects nothing in an empty home directory', () => {
    expect(detectInstalledAgents(home, hermeticEnv())).toEqual([]);
  });

  it('detects an agent from its config directory', () => {
    mkdirSync(join(home, '.cursor'));
    mkdirSync(join(home, '.codex'));

    expect(detectInstalledAgents(home, hermeticEnv())).toEqual(['cursor', 'codex']);
  });

  it('detects Claude Code from either its directory or its config file', () => {
    writeFileSync(join(home, '.claude.json'), '{}');

    expect(detectInstalledAgents(home, hermeticEnv())).toEqual(['claude']);
  });

  it('does not infer Antigravity from the shared .agents directory', () => {
    // `.agents` is the cross-tool skills directory that Codex and Grok Build also
    // read, so it identifies no single agent.
    mkdirSync(join(home, '.agents'));

    expect(detectInstalledAgents(home, hermeticEnv())).toEqual([]);
  });

  it('detects Antigravity from its own global config directory', () => {
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });

    expect(detectInstalledAgents(home, hermeticEnv())).toEqual(['antigravity']);
  });

  it('detects OpenCode from its own global config directory', () => {
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true });

    expect(detectInstalledAgents(home, hermeticEnv())).toEqual(['opencode']);
  });

  it('detects Devin from %APPDATA%\\devin on Windows, not from ~/.config/devin', () => {
    const env = { APPDATA: join(home, 'AppData', 'Roaming') };
    mkdirSync(resolveDevinConfigDir(home, {}, 'linux'), { recursive: true });

    expect(detectInstalledAgents(home, env, 'win32')).toEqual([]);

    mkdirSync(resolveDevinConfigDir(home, env, 'win32'), { recursive: true });

    expect(detectInstalledAgents(home, env, 'win32')).toEqual(['devin']);
  });

  it('detects Pi from its own global agent directory', () => {
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });

    expect(detectInstalledAgents(home, hermeticEnv())).toEqual(['pi']);
  });

  it('defaults to the real user home directory when none is given', () => {
    expect(Array.isArray(detectInstalledAgents())).toBe(true);
  });
});

describe('agentDisplayName', () => {
  it('has a non-empty label for every supported agent', () => {
    for (const agentId of SUPPORTED_AGENT_IDS) {
      expect(agentDisplayName(agentId)).toBeTruthy();
    }
  });

  it('returns the expected label for each agent', () => {
    expect(agentDisplayName('cursor')).toBe('Grok Build');
    expect(agentDisplayName('claude')).toBe('Claude Code');
    expect(agentDisplayName('codex')).toBe('Codex');
    expect(agentDisplayName('copilot')).toBe('Copilot');
    expect(agentDisplayName('antigravity')).toBe('Antigravity');
    expect(agentDisplayName('opencode')).toBe('OpenCode');
    expect(agentDisplayName('devin')).toBe('Devin');
    expect(agentDisplayName('pi')).toBe('Pi');
  });
});
