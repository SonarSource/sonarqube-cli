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

import { describe, expect, it } from 'bun:test';

import {
  classifyRemoteHost,
  isBindableRemote,
  remoteRepositorySlug,
} from '@/commands/init/remote-host.ts';

describe('GitHub alternate SSH endpoint', () => {
  it.each([
    'ssh://git@ssh.github.com:443/Example/Repository.git',
    'ssh://git@SsH.GitHub.Com:443/Example/Repository',
  ])('recognizes %s consistently', (remote) => {
    expect(isBindableRemote(remote)).toBe(true);
    expect(classifyRemoteHost(remote)).toBe('github');
    expect(remoteRepositorySlug(remote)).toBe('Example/Repository');
  });

  it.each([
    'https://ssh.github.com:443/example/repository.git',
    'ssh://git@ssh.github.com:22/example/repository.git',
    'ssh://git@ssh.github.com/example/repository.git',
    'git@ssh.github.com:example/repository.git',
    'ssh://git@ssh.github.com.example.org:443/example/repository.git',
    'ssh://git@evilssh.github.com:443/example/repository.git',
  ])('does not recognize %s as GitHub', (remote) => {
    expect(isBindableRemote(remote)).toBe(false);
    expect(classifyRemoteHost(remote)).toBe('other');
    expect(remoteRepositorySlug(remote)).toBeNull();
  });

  it.each(['', 'example', 'example/repository/extra'])(
    'does not derive a repository slug from malformed path %p',
    (path) => {
      expect(remoteRepositorySlug(`ssh://git@ssh.github.com:443/${path}`)).toBeNull();
    },
  );
});

describe('classifyRemoteHost', () => {
  it.each([
    ['https://github.com/example/repository.git', 'github'],
    ['git@github.com:example/repository.git', 'github'],
    ['https://gitlab.com/example/repository.git', 'gitlab'],
    ['git@gitlab.com:example/repository.git', 'gitlab'],
    ['git@altssh.gitlab.com:group/subgroup/repository.git', 'gitlab'],
    ['ssh://git@ALTSSH.GitLab.com:443/group/subgroup/repository.git', 'gitlab'],
    ['ssh://git@altssh.gitlab.com.example.com:443/group/repository.git', 'other'],
    ['https://dev.azure.com/org/project/_git/repository', 'azure_devops'],
    ['git@ssh.dev.azure.com:v3/org/project/repository', 'azure_devops'],
    ['https://org.visualstudio.com/project/_git/repository', 'azure_devops'],
    ['https://bitbucket.org/example/repository.git', 'bitbucket'],
    ['git@bitbucket.org:example/repository.git', 'bitbucket'],
    ['https://github.example.com/example/repository.git', 'other'],
    ['https://gitlab.example.com/example/repository.git', 'other'],
    ['/local/path/to/repository', 'other'],
  ])('classifies %s as %s', (remote, host) => {
    expect<string | null>(classifyRemoteHost(remote)).toBe(host);
  });

  it('is null without a remote', () => {
    expect(classifyRemoteHost(undefined)).toBeNull();
    expect(classifyRemoteHost('')).toBeNull();
  });
});

describe('isBindableRemote', () => {
  it.each([
    'https://github.com/example/repository.git',
    'git@github.com:example/repository.git',
    'github.com:example/repository.git',
    'ssh://git@github.com/example/repository.git',
    'https://dev.azure.com/org/project/_git/repository',
    'git@ssh.dev.azure.com:v3/org/project/repository',
    'https://org.visualstudio.com/project/_git/repository',
    'https://GitHub.com/example/repository.git',
    'https://bitbucket.org/example/repository.git',
    'git@bitbucket.org:example/repository.git',
    'ssh://git@bitbucket.org/example/repository.git',
    'https://Bitbucket.org/example/repository',
    'https://gitlab.com/example/repository.git',
    'git@gitlab.com:group/subgroup/repository.git',
    'gitlab.com:example/repository.git',
    'ssh://git@gitlab.com/group/subgroup/repository.git',
    'git@altssh.gitlab.com:group/subgroup/repository.git',
    'ssh://git@altssh.gitlab.com:443/group/subgroup/repository.git',
  ])('accepts %s', (remote) => {
    expect(isBindableRemote(remote)).toBe(true);
  });

  it.each([
    'https://bitbucket.example.com/example/repository.git',
    'https://bitbucket.org.example.com/example/repository.git',
    'https://gitlab.example.com/example/repository.git',
    'https://gitlab.com.example.com/example/repository.git',
    'ssh://git@altssh.gitlab.com.example.com:443/group/repository.git',
    'https://github.example.com/example/repository.git',
    'https://evilvisualstudio.com/project/_git/repository',
    '/local/path/to/repository',
    '',
  ])('rejects %s', (remote) => {
    expect(isBindableRemote(remote)).toBe(false);
  });
});

describe('remoteRepositorySlug', () => {
  it.each([
    ['https://github.com/example/repository.git', 'example/repository'],
    ['git@github.com:example/repository.git', 'example/repository'],
    ['github.com:example/repository.git', 'example/repository'],
    ['https://dev.azure.com/org/project/_git/repository', 'project/repository'],
    ['https://org@dev.azure.com/org/project/_git/repository', 'project/repository'],
    ['git@ssh.dev.azure.com:v3/org/project/repository', 'project/repository'],
    ['ssh://git@ssh.dev.azure.com/v3/org/project/repository', 'project/repository'],
    ['https://org.visualstudio.com/project/_git/repository', 'project/repository'],
    [
      'https://org.visualstudio.com/DefaultCollection/project/_git/repository',
      'project/repository',
    ],
    ['org@vs-ssh.visualstudio.com:v3/org/project/repository', 'project/repository'],
    ['https://dev.azure.com/org/project', null],
    ['https://dev.azure.com/org/_git/repository', null],
    ['https://org.visualstudio.com/DefaultCollection/_git/repository', null],
    ['https://org.visualstudio.com/a/b/c/_git/repository', null],
    ['https://github.com/example', null],
    ['https://gitlab.com/example/repository.git', 'example/repository'],
    ['git@gitlab.com:group/subgroup/repository.git', 'group/subgroup/repository'],
    [
      'ssh://git@gitlab.com/group/subgroup/deeper/repository.git',
      'group/subgroup/deeper/repository',
    ],
    ['https://GitLab.com/group/subgroup/repository.git', 'group/subgroup/repository'],
    ['git@altssh.gitlab.com:group/subgroup/repository.git', 'group/subgroup/repository'],
    ['ssh://git@altssh.gitlab.com:443/group/subgroup/repository.git', 'group/subgroup/repository'],
    ['ssh://git@altssh.gitlab.com:443/repository.git', null],
    ['ssh://git@altssh.gitlab.com.example.com:443/group/repository.git', null],
    ['https://gitlab.com/example', null],
    ['https://gitlab.example.com/example/repository.git', null],
    ['https://gitlab.com.example.com/example/repository.git', null],
    ['https://github.com/group/subgroup/repository.git', null],
    ['https://bitbucket.org/workspace/repository.git', 'workspace/repository'],
    ['git@bitbucket.org:workspace/repository.git', 'workspace/repository'],
    ['ssh://git@bitbucket.org/workspace/repository.git', 'workspace/repository'],
    ['https://Bitbucket.org/workspace/repository', 'workspace/repository'],
    ['https://bitbucket.org/workspace', null],
    ['https://bitbucket.org/workspace/repo/extra', null],
    ['https://bitbucket.org/workspace//repo', null],
    ['https://bitbucket.org//repo', null],
    ['https://bitbucket.org/workspace/repo/', null],
    ['https://bitbucket.example.com/workspace/repo.git', null],
    ['https://bitbucket.org.example.com/workspace/repo.git', null],
    ['', null],
  ])('maps %s to %s', (remote, slug) => {
    expect(remoteRepositorySlug(remote)).toBe(slug);
  });
});

describe('Bitbucket Cloud SSH aliases', () => {
  it.each([
    'git@ssh.bitbucket.org:workspace/repository.git',
    'git@altssh.bitbucket.org:workspace/repository.git',
    'ssh://git@ssh.bitbucket.org/workspace/repository.git',
    'ssh://git@altssh.bitbucket.org/workspace/repository.git',
    'ssh://git@altssh.bitbucket.org:443/workspace/repository.git',
    'ssh://git@SSH.Bitbucket.org:22/workspace/repository',
  ])('recognizes %s consistently', (remote) => {
    expect(isBindableRemote(remote)).toBe(true);
    expect(remoteRepositorySlug(remote)).toBe('workspace/repository');
    expect(classifyRemoteHost(remote)).toBe('bitbucket');
  });

  it.each([
    'git@ssh.bitbucket.org.example.com:workspace/repository.git',
    'ssh://git@altssh.bitbucket.org.example.com:443/workspace/repository.git',
    'git@ssh.bitbucket.example.com:workspace/repository.git',
  ])('rejects look-alike %s', (remote) => {
    expect(isBindableRemote(remote)).toBe(false);
    expect(remoteRepositorySlug(remote)).toBeNull();
    expect(classifyRemoteHost(remote)).toBe('other');
  });

  it.each([
    'git@ssh.bitbucket.org:workspace',
    'git@altssh.bitbucket.org:workspace/repository/extra',
    'ssh://git@ssh.bitbucket.org/workspace//repository.git',
    'ssh://git@altssh.bitbucket.org:443//repository.git',
  ])('rejects malformed slug in %s', (remote) => {
    expect(remoteRepositorySlug(remote)).toBeNull();
  });
});
