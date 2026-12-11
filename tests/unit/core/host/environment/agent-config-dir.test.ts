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
import { join, posix, win32 } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  findInvalidAgentConfigEnvWarning,
  resolveAgentConfigEnvOverrides,
  resolveClaudeConfigDir,
  resolveClaudeMcpFile,
  resolveCodexConfigDir,
  resolveCopilotConfigDir,
  resolveOpenCodeConfigDir,
  resolveOpenCodeMcpFile,
  resolvePiConfigDir,
  warnInvalidAgentConfigEnv,
} from '@/core/host/environment/agent-config-dir.ts';

import { FakeConsole } from '../../../../_common/fake-console.ts';

describe('agent configuration directories', () => {
  for (const platform of ['linux', 'win32'] as const) {
    const path = platform === 'win32' ? win32 : posix;
    const home = platform === 'win32' ? String.raw`C:\Users\me` : '/Users/me';
    const absolute = platform === 'win32' ? String.raw`D:\custom config` : '/custom config';
    const customFile =
      platform === 'win32' ? String.raw`D:\custom file\my-oc.json` : '/custom file/my-oc.json';
    for (const value of [
      '~',
      '~/custom pi',
      ' ~/custom pi ',
      ...(platform === 'win32' ? [String.raw`~\custom pi`] : []),
    ]) {
      it(`expands Pi home paths for ${JSON.stringify(value)} on ${platform}`, () => {
        const env = { PI_CODING_AGENT_DIR: value, CLAUDE_CONFIG_DIR: value };
        const expected = path.join(home, value.trim().slice(2));
        expect(resolvePiConfigDir(home, env, platform)).toBe(expected);
        expect(resolveClaudeConfigDir(home, env, platform)).toBe(path.resolve(value.trim()));
        expect(resolveAgentConfigEnvOverrides(env, platform, home)).toEqual({
          PI_CODING_AGENT_DIR: expected,
          CLAUDE_CONFIG_DIR: path.resolve(value.trim()),
        });
      });
    }
    it(`keeps named-user tilde paths literal on ${platform}`, () => {
      expect(resolvePiConfigDir(home, { PI_CODING_AGENT_DIR: '~other/pi' }, platform)).toBe(
        path.resolve('~other/pi'),
      );
    });
    for (const value of [undefined, '', '  ']) {
      it(`uses defaults on ${platform} for ${JSON.stringify(value)}`, () => {
        const env = {
          CLAUDE_CONFIG_DIR: value,
          PI_CODING_AGENT_DIR: value,
          CODEX_HOME: value,
          COPILOT_HOME: value,
          OPENCODE_CONFIG_DIR: value,
          OPENCODE_CONFIG: value,
        };
        expect(resolveClaudeConfigDir(home, env, platform)).toBe(path.join(home, '.claude'));
        expect(resolveClaudeMcpFile(home, env, platform)).toBe(path.join(home, '.claude.json'));
        expect(resolvePiConfigDir(home, env, platform)).toBe(path.join(home, '.pi', 'agent'));
        expect(resolveCodexConfigDir(home, env, platform)).toBe(path.join(home, '.codex'));
        expect(resolveCopilotConfigDir(home, env, platform)).toBe(path.join(home, '.copilot'));
        expect(resolveOpenCodeConfigDir(home, env, platform)).toBe(
          path.join(home, '.config', 'opencode'),
        );
        expect(resolveOpenCodeMcpFile(home, env, platform)).toBe(
          path.join(home, '.config', 'opencode', 'opencode.json'),
        );
      });
    }
    for (const value of [
      absolute,
      ` ${absolute} `,
      'relative config',
      ' config with edge spaces ',
    ]) {
      it(`resolves ${JSON.stringify(value)} on ${platform}`, () => {
        const env = {
          CLAUDE_CONFIG_DIR: value,
          PI_CODING_AGENT_DIR: value,
          CODEX_HOME: value,
          COPILOT_HOME: value,
          OPENCODE_CONFIG_DIR: value,
        };
        const expected = path.resolve(value.trim());
        expect(resolveClaudeConfigDir(home, env, platform)).toBe(expected);
        expect(resolveClaudeMcpFile(home, env, platform)).toBe(path.join(expected, '.claude.json'));
        expect(resolvePiConfigDir(home, env, platform)).toBe(expected);
        expect(resolveCodexConfigDir(home, env, platform)).toBe(expected);
        expect(resolveCopilotConfigDir(home, env, platform)).toBe(expected);
        expect(resolveOpenCodeConfigDir(home, env, platform)).toBe(expected);
        expect(resolveOpenCodeMcpFile(home, env, platform)).toBe(
          path.join(expected, 'opencode.json'),
        );
        expect(resolveAgentConfigEnvOverrides(env, platform)).toEqual({
          CLAUDE_CONFIG_DIR: expected,
          PI_CODING_AGENT_DIR: expected,
          CODEX_HOME: expected,
          COPILOT_HOME: expected,
          OPENCODE_CONFIG_DIR: expected,
        });
        expect(resolveAgentConfigEnvOverrides({ CODEX_HOME: value }, platform, home)).toEqual({
          CODEX_HOME: expected,
        });
        expect(resolveAgentConfigEnvOverrides({ COPILOT_HOME: value }, platform, home)).toEqual({
          COPILOT_HOME: expected,
        });
      });
    }
    it(`gives OPENCODE_CONFIG precedence over OPENCODE_CONFIG_DIR on ${platform}`, () => {
      const env = {
        OPENCODE_CONFIG_DIR: absolute,
        OPENCODE_CONFIG: ` ${customFile} `,
      };
      expect(resolveOpenCodeConfigDir(home, env, platform)).toBe(path.resolve(absolute));
      expect(resolveOpenCodeMcpFile(home, env, platform)).toBe(path.resolve(customFile));
      expect(resolveAgentConfigEnvOverrides(env, platform, home)).toEqual({
        OPENCODE_CONFIG_DIR: path.resolve(absolute),
        OPENCODE_CONFIG: path.resolve(customFile),
      });
    });
  }
});

describe('agent configuration environment warnings', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sonar-agent-env-warn-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns undefined when the variable is unset, blank, or points to a valid directory path', () => {
    const existingDir = join(tempDir, 'existing');
    mkdirSync(existingDir);
    expect(
      findInvalidAgentConfigEnvWarning({ envVar: 'CLAUDE_CONFIG_DIR', kind: 'directory' }, {}),
    ).toBeUndefined();
    expect(
      findInvalidAgentConfigEnvWarning(
        { envVar: 'CLAUDE_CONFIG_DIR', kind: 'directory' },
        { CLAUDE_CONFIG_DIR: '   ' },
      ),
    ).toBeUndefined();
    expect(
      findInvalidAgentConfigEnvWarning(
        { envVar: 'CLAUDE_CONFIG_DIR', kind: 'directory' },
        { CLAUDE_CONFIG_DIR: existingDir },
      ),
    ).toBeUndefined();
    expect(
      findInvalidAgentConfigEnvWarning(
        { envVar: 'CLAUDE_CONFIG_DIR', kind: 'directory' },
        { CLAUDE_CONFIG_DIR: join(tempDir, 'not-yet-created', 'nested') },
      ),
    ).toBeUndefined();
  });

  it('warns on literal tilde paths', () => {
    const warning = findInvalidAgentConfigEnvWarning(
      { envVar: 'CLAUDE_CONFIG_DIR', kind: 'directory' },
      { CLAUDE_CONFIG_DIR: '~/.my-claude' },
    );
    expect(warning).toContain('CLAUDE_CONFIG_DIR');
    expect(warning).toContain('literal "~"');
    expect(
      findInvalidAgentConfigEnvWarning(
        { envVar: 'CODEX_HOME', kind: 'directory' },
        { CODEX_HOME: '~/.my-codex' },
      ),
    ).toContain('CODEX_HOME');
    expect(
      findInvalidAgentConfigEnvWarning(
        { envVar: 'PI_CODING_AGENT_DIR', kind: 'directory' },
        { PI_CODING_AGENT_DIR: '~' },
      ),
    ).toBeUndefined();
  });

  it('warns when a directory variable points to an existing file or under a file ancestor', () => {
    const filePath = join(tempDir, 'not-a-dir');
    writeFileSync(filePath, 'content');

    const directWarning = findInvalidAgentConfigEnvWarning(
      { envVar: 'CLAUDE_CONFIG_DIR', kind: 'directory' },
      { CLAUDE_CONFIG_DIR: filePath },
    );
    expect(directWarning).toContain('points to a file instead of a directory');

    const nestedWarning = findInvalidAgentConfigEnvWarning(
      { envVar: 'CLAUDE_CONFIG_DIR', kind: 'directory' },
      { CLAUDE_CONFIG_DIR: join(filePath, 'sub', 'dir') },
    );
    expect(nestedWarning).toContain('is not a directory');
  });

  it('warns when a file variable points to an existing directory', () => {
    const warning = findInvalidAgentConfigEnvWarning(
      { envVar: 'CLAUDE_CONFIG_DIR', kind: 'file' },
      { CLAUDE_CONFIG_DIR: tempDir },
    );
    expect(warning).toContain('points to a directory instead of a file');
  });

  it('emits warnings through console.warn for matching integration specs', () => {
    const filePath = join(tempDir, 'plain-file');
    writeFileSync(filePath, 'x');
    const console = new FakeConsole();

    warnInvalidAgentConfigEnv('claude-code', console, { CLAUDE_CONFIG_DIR: filePath });
    expect(console.calls.some((call) => call.method === 'warn')).toBe(true);

    const silentConsole = new FakeConsole();
    warnInvalidAgentConfigEnv('unknown-agent', silentConsole, { CLAUDE_CONFIG_DIR: filePath });
    expect(silentConsole.calls).toHaveLength(0);
  });
});
