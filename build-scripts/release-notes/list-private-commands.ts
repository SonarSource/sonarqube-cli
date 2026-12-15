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

/**
 * Prints the Alpha and Private Beta commands and options of the checkout it runs in, as a JSON array.
 *
 * cli-surface.ts copies it into an extracted release so the list matches
 * that release rather than the code running the generator.
 */

import { createCommandTree } from '@/commands/command-tree.ts';
import { createCliRuntime } from '@/core/commands/cli-runtime.ts';
import {
  type LifecycleState,
  type SonarCommand,
  SonarOption,
} from '@/core/commands/sonar-command.ts';
import { TerminalConsole } from '@/core/ui/terminal-console.ts';

const terminal = new TerminalConsole();
const runtime = createCliRuntime({
  console: terminal,
  isAlphaEnabled: true,
  isPrivateBetaEnabled: () => true,
});
const tree = createCommandTree({ console: terminal, runtime });
const entries: string[] = [];

function isPrivate(lifecycle: LifecycleState): boolean {
  return (
    lifecycle.stage === 'alpha' ||
    (lifecycle.stage === 'beta' && lifecycle.betaFlagKey !== undefined)
  );
}

function visit(command: SonarCommand, path: string): void {
  for (const option of command.options) {
    if (option instanceof SonarOption && isPrivate(option.lifecycle)) {
      entries.push(`${path} ${option.long ?? option.flags}`);
    }
  }
  for (const child of command.commands as SonarCommand[]) {
    const childPath = `${path} ${child.name()}`;
    if (isPrivate(child.lifecycle)) {
      entries.push(childPath);
    } else {
      visit(child, childPath);
    }
  }
}

visit(tree, 'sonar');
process.stdout.write(`${JSON.stringify(entries)}\n`);
