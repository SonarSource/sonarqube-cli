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

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';

const CLAUDE_SKILL = join('.claude', 'skills', 'sonar-architecture', 'SKILL.md');
const AGENTS_SKILL = join('.agents', 'skills', 'sonar-architecture', 'SKILL.md');

describe('sonar architecture install-skill', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it('advertises the plugin and marks the installer deprecated', async () => {
    const result = await harness.run('architecture install-skill --help');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('[DEPRECATED]');
    expect(result.stdout).toContain('SonarQube plugin');
  });

  it.each(['architecture install-skill', 'arch install-skill --global --force'])(
    'guides unauthenticated callers to the plugin without changing skill files: %s',
    async (command) => {
      const managed = '<!-- sonar:architecture-skill -->\n# Old skill\n';
      const custom = '# Custom skill\n';
      harness.cwd.writeFile(CLAUDE_SKILL, managed);
      harness.userHome.writeFile(AGENTS_SKILL, custom);

      const result = await harness.run(command);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(
        'sonar-architecture skill is now part of the SonarQube plugin',
      );
      expect(result.stdout).toContain('sonar integrate <agent>');
      expect(readFileSync(join(harness.cwd.path, CLAUDE_SKILL), 'utf8')).toBe(managed);
      expect(readFileSync(join(harness.userHome.path, AGENTS_SKILL), 'utf8')).toBe(custom);
      expect(harness.cwd.exists(AGENTS_SKILL)).toBe(false);
      expect(harness.userHome.exists(CLAUDE_SKILL)).toBe(false);
    },
  );
});
