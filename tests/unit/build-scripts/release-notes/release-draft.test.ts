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

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'bun:test';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const DRAFT_SCRIPT = join(REPO_ROOT, '.github/scripts/release-draft.sh');

const FAKE_GH = `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> gh.log
case "$1 $2" in
  "api --paginate") cat releases.json ;;
  "api repos/"*)
    if [ -f release-by-id.json ]; then
      cat release-by-id.json
    else
      exit 1
    fi
    ;;
  "api -X")
    if [ "$3" = "PATCH" ]; then
      cp release-notes.md patched.md
      echo "$4" > patched-url
    elif [ "$3" = "DELETE" ]; then
      echo "$4" > deleted
    else
      exit 2
    fi
    ;;
  "release create")
    cp release-notes.md created.md
    echo 'https://github.test/draft'
    ;;
  "release edit")
    cp reviewed-release-notes.md published.md
    ;;
  *) exit 2 ;;
esac
`;

describe.skipIf(process.platform === 'win32')('release-draft.sh', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createFixture() {
    const root = mkdtempSync(join(tmpdir(), 'release-draft-test-'));
    dirs.push(root);
    const ghPath = join(root, 'gh');
    writeFileSync(ghPath, FAKE_GH, 'utf8');
    chmodSync(ghPath, 0o755);

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${root}:${process.env.PATH ?? ''}`,
      GH_REPO: 'org/product',
      VERSION: '1.2.3',
      BRANCH: 'master',
      GITHUB_OUTPUT: join(root, 'output'),
      RELEASED_VERSION: '1.2.3.456',
      DRAFT_ID: '42',
      REVIEWED: 'true',
    };

    function setRelease(body: string, draft = true, id = 42): void {
      const release = {
        id,
        tag_name: '1.2.3',
        draft,
        body,
        html_url: 'https://github.test/draft',
      };
      writeFileSync(join(root, 'releases.json'), JSON.stringify([[release]]), 'utf8');
      writeFileSync(join(root, 'release-by-id.json'), JSON.stringify(release), 'utf8');
    }

    function run(operation?: string, extraEnv?: Record<string, string>) {
      const args = operation ? [DRAFT_SCRIPT, operation] : [DRAFT_SCRIPT];
      return spawnSync('bash', args, {
        cwd: root,
        env: { ...baseEnv, ...extraEnv },
        encoding: 'utf8',
      });
    }

    return { root, setRelease, run };
  }

  it('recovers from placeholder drafts, enforces review, and deletes an unmodified draft via direct ID fetch', () => {
    const fixture = createFixture();
    const placeholder = fixture.run('placeholder');
    expect(placeholder.status).toBe(0);
    const placeholderText = placeholder.stdout;
    expect(placeholderText).toContain('Release notes pending. Generation failed');

    // Initial failed generation creates a placeholder draft.
    writeFileSync(join(fixture.root, 'release-notes.md'), placeholderText, 'utf8');
    writeFileSync(join(fixture.root, 'releases.json'), '[[]]', 'utf8');
    expect(fixture.run('prepare').status).toBe(0);
    expect(readFileSync(join(fixture.root, 'created.md'), 'utf8')).toBe(placeholderText);

    // Re-running prepare with another failure does not redundantly PATCH.
    fixture.setRelease(placeholderText);
    expect(fixture.run('prepare').status).toBe(0);
    expect(existsSync(join(fixture.root, 'patched.md'))).toBe(false);

    // Re-running prepare once generation succeeds overwrites the placeholder draft.
    const generated = '# SonarQube CLI v1.2.3\n\n## Features\n\n- A new flag\n';
    writeFileSync(join(fixture.root, 'release-notes.md'), generated, 'utf8');
    expect(fixture.run('prepare').status).toBe(0);
    expect(readFileSync(join(fixture.root, 'patched.md'), 'utf8')).toBe(generated);
    expect(readFileSync(join(fixture.root, 'patched-url'), 'utf8').trim()).toBe(
      'repos/org/product/releases/42',
    );

    // Review rejects empty, placeholder, or unconfirmed drafts.
    for (const body of [' \n\t', placeholderText]) {
      fixture.setRelease(body);
      expect(fixture.run('review').status).not.toBe(0);
    }
    fixture.setRelease(generated);
    expect(fixture.run('review', { REVIEWED: 'false' }).status).not.toBe(0);
    expect(fixture.run('review').status).toBe(0);
    expect(readFileSync(join(fixture.root, 'reviewed-release-notes.md'), 'utf8')).toBe(generated);

    // Publish applies the snapshot and fetches the draft directly by ID without paginating.
    writeFileSync(join(fixture.root, 'gh.log'), '', 'utf8');
    expect(fixture.run('publish').status).toBe(0);
    expect(readFileSync(join(fixture.root, 'published.md'), 'utf8')).toBe(generated);
    expect(readFileSync(join(fixture.root, 'deleted'), 'utf8').trim()).toBe(
      'repos/org/product/releases/42',
    );
    const ghLog = readFileSync(join(fixture.root, 'gh.log'), 'utf8');
    expect(ghLog).toContain('api repos/org/product/releases/42');
    expect(ghLog).not.toContain('--paginate');
  });

  it('preserves human edits on prepare re-run and warns when keeping a post-review edited draft', () => {
    const fixture = createFixture();
    fixture.setRelease('Release owner edits');
    writeFileSync(join(fixture.root, 'release-notes.md'), 'Fresh candidate', 'utf8');

    expect(fixture.run('prepare').status).toBe(0);
    expect(existsSync(join(fixture.root, 'created.md'))).toBe(false);
    expect(existsSync(join(fixture.root, 'patched.md'))).toBe(false);
    expect(readFileSync(join(fixture.root, 'output'), 'utf8')).toContain(
      'draft-url=https://github.test/draft',
    );

    expect(fixture.run('review').status).toBe(0);

    // Draft edited after review is preserved with a warning.
    fixture.setRelease('Later edits', true, 42);
    const publishEdited = fixture.run('publish');
    expect(publishEdited.status).toBe(0);
    expect(publishEdited.stdout).toContain('::warning::');
    expect(existsSync(join(fixture.root, 'deleted'))).toBe(false);

    // Draft promoted in place (draft: false) is left alone without warning.
    fixture.setRelease('Release owner edits', false, 42);
    const publishPromoted = fixture.run('publish');
    expect(publishPromoted.status).toBe(0);
    expect(publishPromoted.stdout).not.toContain('::warning::');
    expect(existsSync(join(fixture.root, 'deleted'))).toBe(false);

    // Draft already deleted (404) succeeds cleanly.
    rmSync(join(fixture.root, 'release-by-id.json'));
    expect(fixture.run('publish').status).toBe(0);
  });

  it('rejects missing/published releases and missing subcommand cleanly', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.root, 'releases.json'), '[[]]', 'utf8');
    expect(fixture.run('review').status).not.toBe(0);

    fixture.setRelease('Already published', false);
    expect(fixture.run('prepare').status).not.toBe(0);
    expect(fixture.run('review').status).not.toBe(0);

    const noArg = fixture.run(undefined);
    expect(noArg.status).toBe(2);
    expect(noArg.stderr).not.toContain('unbound variable');
  });
});
