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

import { parseGitRemote } from '@/core/host/git/remote-parse.ts';

import type { InitRemoteHost } from './telemetry/init-telemetry.ts';

// Public hosts currently recognized for bound-project creation by `sonar init`.
const GITHUB_HOST = 'github.com';
const AZURE_HOSTS = new Set(['dev.azure.com', 'ssh.dev.azure.com']);
const AZURE_LEGACY_HOST_SUFFIX = '.visualstudio.com';
// `<org>/<project>/_git/<repo>` on dev.azure.com, `[<collection>/]<project>/_git/<repo>` on the legacy
// host, `v3/<org>/<project>/<repo>` over SSH. The short `<org>/_git/<repo>` form names no project.
const AZURE_HTTPS_PATH = /^\/[^/]+\/([^/]+)\/_git\/([^/]+)$/;
const AZURE_LEGACY_PATH = /^\/(?:[^/]+\/)?([^/]+)\/_git\/([^/]+)$/;
const LEGACY_DEFAULT_COLLECTION = 'defaultcollection';
const AZURE_SSH_PATH = /^\/v3\/[^/]+\/([^/]+)\/([^/]+)$/;
const GITLAB_HOSTS = new Set(['gitlab.com', 'altssh.gitlab.com']);
const BITBUCKET_HOSTS = new Set(['bitbucket.org', 'ssh.bitbucket.org', 'altssh.bitbucket.org']);

function isAzureHost(host: string): boolean {
  return AZURE_HOSTS.has(host) || host.endsWith(AZURE_LEGACY_HOST_SUFFIX);
}

function isBindableHost(host: string): boolean {
  return (
    host === GITHUB_HOST || GITLAB_HOSTS.has(host) || BITBUCKET_HOSTS.has(host) || isAzureHost(host)
  );
}

/** Whether init recognizes the remote for binding. Self-hosted instances are not recognized. */
export function isBindableRemote(remote: string): boolean {
  const host = parseGitRemote(remote)?.host;
  return host !== undefined && isBindableHost(host);
}

/** The platform hosting the remote, for telemetry; null without a remote. Self-hosted instances are `other`. */
export function classifyRemoteHost(remote: string | undefined): InitRemoteHost | null {
  if (!remote) {
    return null;
  }
  const host = parseGitRemote(remote)?.host;
  if (host === GITHUB_HOST) return 'github';
  if (host !== undefined && GITLAB_HOSTS.has(host)) return 'gitlab';
  if (host !== undefined && isAzureHost(host)) return 'azure_devops';
  if (host !== undefined && BITBUCKET_HOSTS.has(host)) return 'bitbucket';
  return 'other';
}

/**
 * The repository slug `sonar import --repo` expects: `owner/repo` on GitHub, `project/repo` on
 * Azure DevOps, `workspace/repo` on Bitbucket Cloud, and the full namespace/repository path on
 * GitLab.com. Null for unsupported remotes.
 */
export function remoteRepositorySlug(remote: string): string | null {
  const parsed = parseGitRemote(remote);
  if (!parsed || !isBindableHost(parsed.host)) {
    return null;
  }
  const { host, path } = parsed;
  if (isAzureHost(host)) {
    const pattern = host.endsWith(AZURE_LEGACY_HOST_SUFFIX) ? AZURE_LEGACY_PATH : AZURE_HTTPS_PATH;
    const match = pattern.exec(path) ?? AZURE_SSH_PATH.exec(path);
    if (!match || match[1].toLowerCase() === LEGACY_DEFAULT_COLLECTION) {
      return null;
    }
    return `${match[1]}/${match[2]}`;
  }
  if (BITBUCKET_HOSTS.has(host)) {
    const segments = path.slice(1).split('/');
    return segments.length === 2 && segments.every(Boolean) ? segments.join('/') : null;
  }
  const parts = path.split('/').filter(Boolean);
  const validPath = GITLAB_HOSTS.has(host) ? parts.length >= 2 : parts.length === 2;
  return validPath ? parts.join('/') : null;
}
