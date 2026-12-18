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

import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import type { BoundNewPath } from '@/commands/init/init-outcome.ts';
import { runBoundNew } from '@/commands/init/steps/bind.ts';
import { bindNewRoots } from '@/commands/init/steps/monorepo-bind.ts';
import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { SONARCLOUD_URL } from '@/core/config-constants.ts';
import { SonarHttpClient } from '@/core/server/http-client.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';
import { mockFetch } from '../../helpers/mock-fetch.ts';

const AUTH = new ResolvedAuth({
  token: 'test-token',
  serverUrl: SONARCLOUD_URL,
  orgKey: 'org',
  connectionType: 'cloud',
  source: 'state',
});

// Server binding also constructs this path without Cloud organization metadata.
const PATH: BoundNewPath = {
  path: 'bound-new',
  projectRoot: '/project',
  remote: 'https://github.com/example/repository.git',
  repositorySlug: 'example/repository',
};

function deps() {
  return {
    auth: AUTH,
    http: new SonarHttpClient(SONARCLOUD_URL, 'test-token'),
    console: new FakeConsole(),
    interactive: false,
    dryRun: true,
  };
}

describe('runBoundNew without preflight metadata', () => {
  let fetchSpy: ReturnType<typeof spyOn>;

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  it('resolves Cloud permissions before previewing a binding', async () => {
    fetchSpy = mockFetch({
      organizations: [{ key: 'org', actions: { admin: true }, alm: { key: 'github' } }],
    });

    expect(await runBoundNew(PATH, deps())).toEqual({
      kind: 'dry-run',
      action: {
        type: 'bind',
        projectRoot: PATH.projectRoot,
        repositorySlug: 'example/repository',
        organization: 'org',
        authorizationNeeded: false,
      },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('does not bypass Cloud permissions when organization metadata is absent', async () => {
    fetchSpy = mockFetch({ organizations: [{ key: 'org', actions: { admin: false } }] });

    // eslint-disable-next-line @typescript-eslint/await-thenable
    await expect(runBoundNew(PATH, deps())).rejects.toThrow(
      "You must be an administrator of organization 'org'",
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('bindNewRoots dry run for an unlinked organization', () => {
  let fetchSpy: ReturnType<typeof spyOn>;

  afterEach(() => {
    fetchSpy?.mockRestore();
  });

  const roots = ['a', 'b'].map((name) => ({
    path: name,
    projectRoot: `/project/${name}`,
    projectKey: `org_${name}`,
    projectName: name,
  }));

  it('fails without a terminal, as the real run does', async () => {
    fetchSpy = mockFetch({ organizations: [{ key: 'org', actions: { admin: true } }] });

    // eslint-disable-next-line @typescript-eslint/await-thenable
    await expect(bindNewRoots(roots, PATH.remote, deps())).rejects.toThrow(
      "Organization 'org' is not linked to your DevOps platform",
    );
  });

  it('previews the authorization with a terminal', async () => {
    fetchSpy = mockFetch({ organizations: [{ key: 'org', actions: { admin: true } }] });

    const results = await bindNewRoots(roots, PATH.remote, { ...deps(), interactive: true });

    expect(results?.map((result) => result.kind)).toEqual(['would-bind', 'would-bind']);
  });
});
