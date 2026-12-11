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

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { resolveClaudeConfigDir } from '@/core/host/environment/agent-config-dir.ts';
import type { Console } from '@/core/ui/console.ts';

const LEGACY_SKILL_MARKER = '<!-- sonar:architecture-skill -->';

export async function warnLegacyArchitectureSkills(
  console: Console,
  roots: string[],
): Promise<void> {
  const paths = [...new Set(roots)].flatMap((root) =>
    [
      join(root, '.claude'),
      ...(root === homedir() ? [resolveClaudeConfigDir(root)] : []),
      join(root, '.agents'),
    ].map((dir) => join(dir, 'skills', 'sonar-architecture', 'SKILL.md')),
  );
  await Promise.all([...new Set(paths)].map((path) => warnIfLegacySkill(console, path)));
}

async function warnIfLegacySkill(console: Console, path: string): Promise<void> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`Could not check for a legacy architecture skill at '${path}'.`);
    }
    return;
  }
  if (content.includes(LEGACY_SKILL_MARKER)) {
    console.warn(
      `Legacy standalone architecture skill found: ${path}\nIt may shadow the SonarQube plugin skill. After installing or updating the plugin, review and remove this copy if it is no longer needed.`,
    );
  }
}
