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
const LEGACY_START = '<!-- sonar:begin:sonarqube-architecture-coding -->';
const LEGACY_BLOCK = `${LEGACY_START}\n# Architecture while coding\n<!-- sonar:end:sonarqube-architecture-coding -->\n`;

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

  it('hides the compatibility command from root help', async () => {
    const result = await harness.run('--help');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('install-skill');
  });

  it('warns and continues cleanup when one instruction file cannot be read', async () => {
    harness.cwd.writeFile('CLAUDE.md/keep.txt', 'Leave this directory alone.');
    harness.cwd.writeFile('AGENTS.md', LEGACY_BLOCK);

    const result = await harness.run('architecture install-skill');

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Install or update the plugin in your agent.');
    expect(result.stderr).toContain(
      "Could not clean up legacy architecture instructions in 'CLAUDE.md'",
    );
    expect(result.stderr).toContain('Remove the');
    expect(harness.cwd.exists('AGENTS.md')).toBe(false);
    expect(readFileSync(join(harness.cwd.path, 'CLAUDE.md/keep.txt'), 'utf8')).toBe(
      'Leave this directory alone.',
    );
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
      expect(result.stderr).toContain('is deprecated since');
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

  it.each(['architecture install-skill', 'arch install-skill --global'])(
    'warns about legacy copies in scope without changing them: %s',
    async (command) => {
      const content = '<!-- sonar:architecture-skill -->\n# Old skill with local edits\n';
      for (const dir of [harness.cwd, harness.userHome]) {
        dir.writeFile(CLAUDE_SKILL, content);
        dir.writeFile(AGENTS_SKILL, content);
      }

      const result = await harness.run(command);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('may shadow the SonarQube plugin skill');
      expect(result.stderr).toContain('review and remove this copy');
      for (const file of [CLAUDE_SKILL, AGENTS_SKILL]) {
        const projectPath = join(harness.cwd.path, file);
        const userPath = join(harness.userHome.path, file);
        expect(result.stderr).toContain(`Legacy standalone architecture skill found: ${userPath}`);
        if (command.includes('--global')) {
          expect(result.stderr).not.toContain(
            `Legacy standalone architecture skill found: ${projectPath}`,
          );
        } else {
          expect(result.stderr).toContain(
            `Legacy standalone architecture skill found: ${projectPath}`,
          );
        }
        expect(readFileSync(projectPath, 'utf8')).toBe(content);
        expect(readFileSync(userPath, 'utf8')).toBe(content);
      }
    },
  );

  it('does not label custom skills without the managed marker as legacy', async () => {
    const custom = '# Custom architecture skill\n';
    harness.cwd.writeFile(CLAUDE_SKILL, custom);
    harness.userHome.writeFile(AGENTS_SKILL, custom);

    const result = await harness.run('architecture install-skill');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain('Legacy standalone architecture skill found');
    expect(readFileSync(join(harness.cwd.path, CLAUDE_SKILL), 'utf8')).toBe(custom);
    expect(readFileSync(join(harness.userHome.path, AGENTS_SKILL), 'utf8')).toBe(custom);
  });

  it('warns without failing when a legacy skill path cannot be read', async () => {
    harness.cwd.writeFile(join(CLAUDE_SKILL, 'keep.txt'), 'Keep this directory.');

    const result = await harness.run('architecture install-skill');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      `Could not check for a legacy architecture skill at '${join(harness.cwd.path, CLAUDE_SKILL)}'`,
    );
    expect(readFileSync(join(harness.cwd.path, CLAUDE_SKILL, 'keep.txt'), 'utf8')).toBe(
      'Keep this directory.',
    );
  });

  it('removes only the complete legacy block from project instruction files', async () => {
    harness.cwd.writeFile('CLAUDE.md', LEGACY_BLOCK);
    harness.cwd.writeFile('AGENTS.md', `# Team rules\n\n${LEGACY_BLOCK}\nKeep functions small.\n`);
    harness.userHome.writeFile('AGENTS.md', LEGACY_BLOCK);

    const result = await harness.run('architecture install-skill');

    expect(result.exitCode).toBe(0);
    expect(harness.cwd.exists('CLAUDE.md')).toBe(false);
    expect(readFileSync(join(harness.cwd.path, 'AGENTS.md'), 'utf8')).toBe(
      '# Team rules\n\nKeep functions small.\n',
    );
    expect(readFileSync(join(harness.userHome.path, 'AGENTS.md'), 'utf8')).toBe(LEGACY_BLOCK);
  });

  it('leaves an incomplete legacy marker and surrounding instructions intact', async () => {
    const incomplete = `${LEGACY_START}\n# Team rules\n`;
    harness.cwd.writeFile('AGENTS.md', incomplete);
    harness.cwd.writeFile('CLAUDE.md', `${incomplete}\n${LEGACY_BLOCK}`);

    const result = await harness.run('architecture install-skill');

    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(harness.cwd.path, 'AGENTS.md'), 'utf8')).toBe(incomplete);
    expect(readFileSync(join(harness.cwd.path, 'CLAUDE.md'), 'utf8')).toBe(incomplete);
  });

  it('skips instruction cleanup with --global', async () => {
    harness.cwd.writeFile('CLAUDE.md', LEGACY_BLOCK);
    harness.userHome.writeFile('AGENTS.md', LEGACY_BLOCK);

    const result = await harness.run('arch install-skill --global');

    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(harness.cwd.path, 'CLAUDE.md'), 'utf8')).toBe(LEGACY_BLOCK);
    expect(readFileSync(join(harness.userHome.path, 'AGENTS.md'), 'utf8')).toBe(LEGACY_BLOCK);
  });
});
