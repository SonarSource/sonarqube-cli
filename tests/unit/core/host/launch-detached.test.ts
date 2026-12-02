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

import { resolve } from 'node:path';

import { describe, expect, it } from 'bun:test';

import { launchDetached } from '@/core/host/browser.ts';

const REPO_ROOT = resolve(import.meta.dir, '../../../..');
const CHILD_RUNS_MS = 3000;
const STALL_TIMEOUT_MS = 15_000;

describe('launchDetached()', () => {
  it('resolves once the command runs, without waiting for it to finish', async () => {
    // Keeps this runner's event loop alive, so a regression fails here instead of stalling the runner.
    const keepAlive = setTimeout(() => {}, CHILD_RUNS_MS * 2);
    const startedAt = performance.now();

    await launchDetached(process.execPath, ['-e', `setTimeout(() => {}, ${CHILD_RUNS_MS})`]);

    clearTimeout(keepAlive);
    expect(performance.now() - startedAt).toBeLessThan(CHILD_RUNS_MS);
  });

  it('rejects when the command does not exist', async () => {
    // eslint-disable-next-line @typescript-eslint/await-thenable
    await expect(launchDetached('sonar-cli-no-such-browser-opener', [])).rejects.toThrow(
      'sonar-cli-no-such-browser-opener not found on this system',
    );
  });

  it(
    'lets a process that only awaits the launch finish',
    async () => {
      // A fresh process has nothing else keeping its event loop alive, as when `sonar init` opens the browser.
      const script = `
        import { launchDetached } from '@/core/host/browser.ts';
        await launchDetached(process.execPath, ['-e', '']);
        console.log('launched');
      `;
      const child = Bun.spawn([process.execPath, '-e', script], {
        cwd: REPO_ROOT,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const timer = setTimeout(() => {
        child.kill();
      }, STALL_TIMEOUT_MS);

      const exitCode = await child.exited;
      clearTimeout(timer);

      expect(await new Response(child.stdout).text()).toContain('launched');
      expect(exitCode).toBe(0);
    },
    STALL_TIMEOUT_MS + 5000,
  );
});
