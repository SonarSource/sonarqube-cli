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
import type { Command } from 'commander';

import { createCommandTree } from '@/commands/command-tree.ts';
import type { SonarCommand } from '@/core/commands/sonar-command.ts';

import { FakeConsole } from '../../_common/fake-console.ts';

const COMMAND_TREE = createCommandTree({ console: new FakeConsole() });

function resolveCommand(path: string[]): Command {
  let current: Command = COMMAND_TREE;
  for (const segment of path) {
    const next = current.commands.find((command) => command.name() === segment);
    if (!next) {
      throw new Error(`Unknown command segment: ${segment}`);
    }
    current = next;
  }
  return current;
}

describe('createCommandTree', () => {
  it('describes every installed Codex component', () => {
    const description = resolveCommand(['integrate', 'codex']).description();
    for (const part of ['secrets scanning hooks', 'Vortex analysis', 'MCP Server']) {
      expect(description).toContain(part);
    }
  });

  it('registers stats as a public Beta command in the CLI root help section', () => {
    const stats = resolveCommand(['stats']) as SonarCommand;
    // No flag key: a Private Beta key would hide it from the public docs and default runtime.
    expect(stats.lifecycle).toEqual({ stage: 'beta' });
    expect(stats.rootHelpMetadata.category).toBe('cli');
  });

  it('does not register the crash command outside Sentry tests', () => {
    expect(() => resolveCommand(['crash'])).toThrow();
  });

  it('registers init as a stable command in the setup root help section', () => {
    const init = resolveCommand(['init']) as SonarCommand;
    expect(init.lifecycle).toEqual({ stage: 'stable' });
    expect(init.rootHelpMetadata.category).toBe('setup');
  });

  it('still accepts the deprecated --project on post-tool-use hooks', () => {
    for (const cmd of ['claude-post-tool-use', 'codex-post-tool-use']) {
      const hook = resolveCommand(['hook', cmd]);
      // Metadata only: parse() would run the real hook handler (stdin, Sentry, telemetry).
      expect(hook.options.some((option) => option.long === '--project')).toBe(true);
    }
  });
});
