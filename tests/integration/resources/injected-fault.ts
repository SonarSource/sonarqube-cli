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

// Preloaded into the compiled CLI with BUN_OPTIONS to make it fail the way a bug would.

const bug = () => new TypeError('injected bug');

function onceErrorHandlersAreSet(fail: () => void): void {
  const original = process.on.bind(process);
  process.on = ((event: string, listener: (...args: unknown[]) => void) => {
    original(event, listener);
    if (event === 'unhandledRejection') setTimeout(fail, 0);
    return process;
  }) as typeof process.on;
}

switch (process.env.INJECTED_FAULT) {
  case 'command':
    process.stdout.write = () => {
      throw bug();
    };
    break;
  case 'timer':
    onceErrorHandlersAreSet(() => {
      throw bug();
    });
    break;
  case 'rejection':
    onceErrorHandlersAreSet(() => {
      void Promise.reject(bug());
    });
    break;
}
