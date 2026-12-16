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

// Unit tests for `sonar link`, mocking SharedProjectConfigFile and git-root
// resolution instead of touching a real repository (covered end-to-end by the
// integration spec at tests/integration/specs/link/link.test.ts).

import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, Mock, spyOn } from 'bun:test';

import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { CommandAuthenticatedInvocationContext } from '@/core/commands/invocation-context.ts';
import { SHARED_PROJECT_CONFIG_FILE_NAME } from '@/core/config-constants.ts';
import * as gitWorktree from '@/core/host/git/worktree.ts';
import { canonicalizePath } from '@/core/io/fs-utils.ts';
import {
  type ConfigItem,
  type SharedProjectConfigEntry,
  sharedProjectConfigFile,
  throwOnInvalidConfig,
} from '@/core/project-discovery/shared-project-config.ts';
import { okAsync } from '@/core/result.ts';
import { ProjectsClient } from '@/core/server/projects.ts';

import { link, type LinkOptions } from '../../../../src/commands/link/index.ts';
import { FakeConsole } from '../../../_common/fake-console.ts';

/** The item for `entry`, with `path` relative to the current directory, which the tests use as the git root. */
function item(entry: SharedProjectConfigEntry): ConfigItem {
  return { entry, root: canonicalizePath(resolve(process.cwd(), entry.path)) };
}

const onPremAuth = new ResolvedAuth({
  token: 'test-token',
  serverUrl: 'https://sonarqube.example.com',
  connectionType: 'on-premise',
  source: 'state',
});

const cloudAuth = new ResolvedAuth({
  token: 'test-token',
  serverUrl: 'https://sonarcloud.io',
  orgKey: 'my-org',
  connectionType: 'cloud',
  source: 'state',
});

describe('link', () => {
  let fake: FakeConsole;
  let gitRootSpy: Mock<typeof gitWorktree.resolveGitRepoRoot>;
  let saveSpy: Mock<typeof sharedProjectConfigFile.writeItems>;
  let entriesSpy: Mock<typeof sharedProjectConfigFile.readItems>;

  function ctxFor(auth: ResolvedAuth): CommandAuthenticatedInvocationContext {
    return new CommandAuthenticatedInvocationContext(auth, fake);
  }

  beforeEach(() => {
    fake = new FakeConsole();
    // process.cwd() always exists, so it doubles as a real target directory
    // without needing to create one on disk for these tests.
    gitRootSpy = spyOn(gitWorktree, 'resolveGitRepoRoot').mockResolvedValue(process.cwd());
    saveSpy = spyOn(sharedProjectConfigFile, 'writeItems').mockResolvedValue(undefined);
    entriesSpy = spyOn(sharedProjectConfigFile, 'readItems').mockResolvedValue([]);
  });

  afterEach(() => {
    gitRootSpy.mockRestore();
    saveSpy.mockRestore();
    entriesSpy.mockRestore();
  });

  it('writes a Server entry derived from an on-premise connection', async () => {
    await link(['my_project'], {}, ctxFor(onPremAuth));

    expect(saveSpy).toHaveBeenCalledWith(process.cwd(), [
      item({ projectKey: 'my_project', path: '.', serverUrl: onPremAuth.serverUrl }),
    ]);
  });

  it('writes a Cloud entry derived from a Cloud connection', async () => {
    await link(['my_project'], {}, ctxFor(cloudAuth));

    expect(saveSpy).toHaveBeenCalledWith(process.cwd(), [
      item({ projectKey: 'my_project', path: '.', region: 'eu', organization: 'my-org' }),
    ]);
  });

  it.each([{ path: 'services/api' }, { path: '.' }, { monorepo: true }])(
    'rejects the removed option %j with a hint to name the folders, without writing',
    async (options: LinkOptions) => {
      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(link(['my_project'], options, ctxFor(onPremAuth))).rejects.toMatchObject({
        message: '--path and --monorepo are no longer supported.',
        remediationHint:
          'Name the folders instead: sonar link services/api=<key> services/web=<key>',
      });
      expect(saveSpy).not.toHaveBeenCalled();
    },
  );

  it('warns and writes to the current directory when no git repository is found', async () => {
    gitRootSpy.mockResolvedValue(null);

    await link(['my_project'], {}, ctxFor(onPremAuth));

    expect(saveSpy).toHaveBeenCalledWith(process.cwd(), expect.anything());
    const warnings = fake.calls.filter((c) => c.method === 'warn');
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0].args[0])).toContain('No git repository found');
  });

  it('does not warn about a missing git repository when one is found', async () => {
    await link(['my_project'], {}, ctxFor(onPremAuth));

    expect(fake.calls.filter((c) => c.method === 'warn')).toHaveLength(0);
  });

  it('canonicalizes a symlinked git root so the write target and summary agree', async () => {
    const realDir = mkdtempSync(join(tmpdir(), 'link-canon-real-'));
    const symlinkDir = join(tmpdir(), `link-canon-symlink-${Date.now()}`);
    symlinkSync(realDir, symlinkDir);
    gitRootSpy.mockResolvedValue(symlinkDir);

    try {
      await link(['my_project'], {}, ctxFor(onPremAuth));

      const canonicalRealDir = canonicalizePath(realDir);
      expect(saveSpy).toHaveBeenCalledWith(canonicalRealDir, expect.anything());

      const successCall = fake.calls.find((c) => c.method === 'success');
      const message = String(successCall?.args[0]);
      expect(message).toContain(`Linked ${canonicalRealDir}`);
      expect(message).toContain(
        `Config saved to ${join(canonicalRealDir, SHARED_PROJECT_CONFIG_FILE_NAME)}`,
      );
    } finally {
      rmSync(symlinkDir, { recursive: true, force: true });
      rmSync(realDir, { recursive: true, force: true });
    }
  });

  const other = item({ projectKey: 'other', path: 'src', serverUrl: onPremAuth.serverUrl });
  const mine = item({ projectKey: 'my_project', path: '.', serverUrl: onPremAuth.serverUrl });

  it('replaces the other mappings for a bare key, and warns which ones it removed', async () => {
    entriesSpy.mockResolvedValue([other]);

    await link(['my_project'], {}, ctxFor(onPremAuth));

    expect(saveSpy).toHaveBeenCalledWith(process.cwd(), [mine]);
    const warnings = fake.calls.filter((c) => c.method === 'warn');
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0].args[0])).toContain('(other)');
    expect(String(warnings[0].args[0])).toContain("'sonar link <folder>=<key>'");
  });

  it('reads the config strictly, so a problem in it stops the link before anything is written', async () => {
    await link(['my_project'], {}, ctxFor(onPremAuth));

    expect(entriesSpy).toHaveBeenCalledWith(process.cwd(), throwOnInvalidConfig);
  });

  describe('folder arguments', () => {
    let findSpy: Mock<ProjectsClient['findProject']>;

    beforeEach(() => {
      findSpy = spyOn(ProjectsClient.prototype, 'findProject').mockImplementation((key) =>
        okAsync({ key, name: key }),
      );
    });

    afterEach(() => {
      findSpy.mockRestore();
    });

    it('adds a folder to the existing mappings and keeps the others', async () => {
      entriesSpy.mockResolvedValue([other]);

      await link(['.=my_project'], {}, ctxFor(onPremAuth));

      expect(saveSpy).toHaveBeenCalledWith(process.cwd(), [other, mine]);
      expect(fake.calls.filter((c) => c.method === 'warn')).toHaveLength(0);
      expect(String(fake.calls.find((c) => c.method === 'success')?.args[0])).toContain(
        '(monorepo mapping)',
      );
    });

    it('links several folders in one write', async () => {
      await link(['src=api_key', 'tests=web_key'], {}, ctxFor(onPremAuth));

      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(saveSpy).toHaveBeenCalledWith(process.cwd(), [
        item({ projectKey: 'api_key', path: 'src', serverUrl: onPremAuth.serverUrl }),
        item({ projectKey: 'web_key', path: 'tests', serverUrl: onPremAuth.serverUrl }),
      ]);
      expect(String(fake.calls.find((c) => c.method === 'success')?.args[0])).toContain(
        'Linked 2 folders',
      );
    });

    it('updates the link of a folder that is already linked in place', async () => {
      entriesSpy.mockResolvedValue([other]);

      await link(['src=renamed'], {}, ctxFor(onPremAuth));

      expect(saveSpy).toHaveBeenCalledWith(process.cwd(), [
        item({ projectKey: 'renamed', path: 'src', serverUrl: onPremAuth.serverUrl }),
      ]);
    });

    it('writes nothing when any key is missing, naming each missing project', async () => {
      findSpy.mockImplementation((key) => okAsync(key === 'present' ? { key, name: key } : null));

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(
        link(['src=gone_one', 'tests=present', 'docs=gone_two'], {}, ctxFor(onPremAuth)),
      ).rejects.toMatchObject({
        message: 'Project gone_one not found.\nProject gone_two not found.',
        remediationHint: "Check the key: 'sonar link' only links existing projects.",
      });
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it('does not look the key up for a bare key', async () => {
      await link(['my_project'], {}, ctxFor(onPremAuth));

      expect(findSpy).not.toHaveBeenCalled();
    });

    it('rejects a folder outside the repository without a lookup or a write', async () => {
      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(link(['../=my_project'], {}, ctxFor(onPremAuth))).rejects.toThrow(
        "Folder in '../=my_project' is outside the repository",
      );
      expect(findSpy).not.toHaveBeenCalled();
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it('rejects a bare key mixed with folders, without a lookup or a write', async () => {
      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(link(['my_project', 'src=api_key'], {}, ctxFor(onPremAuth))).rejects.toThrow(
        'cannot be combined',
      );
      expect(findSpy).not.toHaveBeenCalled();
      expect(saveSpy).not.toHaveBeenCalled();
    });
  });
});
