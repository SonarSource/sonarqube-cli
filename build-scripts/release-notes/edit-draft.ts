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

import { callAnthropic } from './anthropic.ts';
import { describeError } from './describe-error.ts';

const EDITOR_BRIEF = readFileSync(
  new URL('./release-notes-editor.md', import.meta.url),
  'utf8',
).trim();

/**
 * Shortens the draft in a second call. Keeps the draft when the call fails or when the edit stops
 * mentioning a removal or deprecation that the draft mentions.
 */
export async function editDraft(
  apiKey: string,
  model: string,
  draft: string,
  mustMention: string[][],
): Promise<string> {
  try {
    console.error('Editing the draft…');
    const edited = await callAnthropic(apiKey, model, EDITOR_BRIEF, draft);
    const dropped = mustMention.filter(
      (names) => mentionsAll(draft, names) && !mentionsAll(edited, names),
    );
    if (dropped.length > 0) {
      const list = dropped.map((names) => names.map((name) => `\`${name}\``).join(' ')).join(', ');
      throw new Error(`the edit no longer mentions ${list}`);
    }
    return edited;
  } catch (err) {
    console.error(
      `::warning::Editing the release notes failed; keeping the draft: ${describeError(err)}`,
    );
    return draft;
  }
}

function mentionsAll(text: string, names: string[]): boolean {
  return names.every((name) => text.includes(name));
}
