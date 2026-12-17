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

import { join, resolve } from 'node:path';

import { requireCloudOrganization } from '@/core/auth/auth-resolver.ts';
import { InvalidOptionError } from '@/core/commands/command-error.ts';
import type { CommandAuthenticatedInvocationContext } from '@/core/commands/invocation-context.ts';
import { SHARED_PROJECT_CONFIG_FILE_NAME } from '@/core/config-constants.ts';
import { canonicalizePath, isAncestorOrSelf } from '@/core/io/fs-utils.ts';
import {
  linkItem,
  type LinkTarget,
  type ProjectLink,
  relativeProjectPath,
  resolveConfigDir,
  withLink,
} from '@/core/project-discovery/link-target.ts';
import {
  type ConfigItem,
  sharedProjectConfigFile,
  throwOnInvalidConfig,
} from '@/core/project-discovery/shared-project-config.ts';
import { ProjectsClient } from '@/core/server/projects.ts';

import {
  type FolderLink,
  type LinkRequest,
  parseLinkArguments,
  rejectRemovedLinkOptions,
  type RemovedLinkOptions,
} from './arguments.ts';
import { chooseProjectFolders } from './choose-folder.ts';
import { assertCanChooseProject, chooseProjectKey } from './choose-project.ts';
import { TreeFolderPicker } from './folder-picker.ts';

/** The removed `--path` and `--monorepo`, still parsed so they fail with a hint. */
export type LinkOptions = RemovedLinkOptions;

/** Rejects a malformed request before login, a prompt, a server call or a write. */
export function validateLinkRequest(args: readonly string[], options: LinkOptions): LinkRequest {
  rejectRemovedLinkOptions(options);
  return parseLinkArguments(args);
}

function assertLinkable(request: LinkRequest, ctx: CommandAuthenticatedInvocationContext): void {
  if (ctx.auth.connectionType === 'cloud') {
    requireCloudOrganization(ctx.auth);
  }
  if (request.kind === 'prompt') {
    assertCanChooseProject(ctx);
  }
}

async function resolveConfigTarget({
  console,
}: CommandAuthenticatedInvocationContext): Promise<LinkTarget> {
  const { targetDir, inGitRepository } = await resolveConfigDir(process.cwd());
  if (!inGitRepository) {
    console.warn('No git repository found. Writing to the current directory instead.');
  }
  return { targetDir, projectRoot: targetDir, inGitRepository };
}

/** The folders the user ticks under the config directory, at least one; `undefined` for the root alone. */
async function chooseTargets(
  { targetDir, inGitRepository }: LinkTarget,
  items: readonly ConfigItem[],
  { console }: CommandAuthenticatedInvocationContext,
): Promise<LinkTarget[] | undefined> {
  const folders = await chooseProjectFolders(
    targetDir,
    { inGitRepository, items },
    new TreeFolderPicker(console),
    console,
  );
  return folders?.map((projectRoot) => ({ targetDir, projectRoot, inGitRepository }));
}

/** The named folders as links, each inside the directory `.sonar-config.json` goes in. */
function folderLinks(
  { targetDir }: LinkTarget,
  projectRoot: string,
  folders: readonly FolderLink[],
): ProjectLink[] {
  return folders.map(({ path, projectKey, argument }) => {
    const folder = canonicalizePath(resolve(projectRoot, path));
    if (!isAncestorOrSelf(targetDir, folder)) {
      throw new InvalidOptionError(
        `Folder in '${argument}' is outside the repository at ${targetDir}.`,
        'Run sonar link from inside the repository that holds the folders.',
      );
    }
    return { projectRoot: folder, projectKey };
  });
}

/** Linking never creates a project, so every named key must exist before any link is written. */
async function assertProjectsExist(
  links: readonly ProjectLink[],
  { auth, connection }: CommandAuthenticatedInvocationContext,
): Promise<void> {
  const projects = new ProjectsClient(connection.httpClient);
  const checked = await Promise.all(
    links.map(async ({ projectKey }) => ({
      projectKey,
      found: await projects.findProject(projectKey, auth.orgKey).orThrow(),
    })),
  );
  const missing = checked.filter(({ found }) => !found);
  if (missing.length > 0) {
    throw new InvalidOptionError(
      missing.map(({ projectKey }) => `Project ${projectKey} not found.`).join('\n'),
      "Check the key: 'sonar link' only links existing projects.",
    );
  }
}

function savedConfigLines({ targetDir, inGitRepository }: LinkTarget): string[] {
  const lines = [`Config saved to ${join(targetDir, SHARED_PROJECT_CONFIG_FILE_NAME)}`];
  if (inGitRepository) {
    lines.push(`Commit ${SHARED_PROJECT_CONFIG_FILE_NAME} to share it.`);
  }
  return lines;
}

function reportLinked(
  console: CommandAuthenticatedInvocationContext['console'],
  target: LinkTarget,
  links: readonly ProjectLink[],
  before: readonly ConfigItem[],
  after: readonly ConfigItem[],
): void {
  const removed = before.filter((item) => !after.some((kept) => kept.root === item.root));
  if (removed.length > 0) {
    const removedNames = removed.map((item) => item.entry.projectKey);
    console.warn(
      `Removed the other mappings in ${SHARED_PROJECT_CONFIG_FILE_NAME} (${removedNames.join(', ')}). Use 'sonar link <folder>=<key>' to add a link without replacing them.`,
    );
  }
  const [first] = links;
  if (links.length === 1) {
    const mapping = after.length > 1 ? ' (monorepo mapping)' : '';
    console.success(
      [
        `Linked ${first.projectRoot} to project ${first.projectKey}${mapping}`,
        ...savedConfigLines(target),
      ].join('\n'),
    );
    return;
  }
  const rows = links.map(
    ({ projectRoot, projectKey }) =>
      `  ${relativeProjectPath(target.targetDir, projectRoot)} → ${projectKey}`,
  );
  console.success(
    [
      `Linked ${links.length} folders (monorepo mappings):`,
      ...rows,
      ...savedConfigLines(target),
    ].join('\n'),
  );
}

/** Validates the request, picks the project key when none was given, writes the link, reports it. */
export async function linkProject(
  args: readonly string[],
  options: LinkOptions,
  ctx: CommandAuthenticatedInvocationContext,
): Promise<void> {
  const request = validateLinkRequest(args, options);
  assertLinkable(request, ctx);
  const target = await resolveConfigTarget(ctx);
  // Read once: the prompts show these links, and the write applies the user's choices to them.
  const items = await sharedProjectConfigFile.readItems(target.targetDir, throwOnInvalidConfig);

  if (request.kind === 'folders') {
    const links = folderLinks(target, request.projectRoot, request.folders);
    await assertProjectsExist(links, ctx);
    // Named folders join what is already linked.
    await saveLinks(target, links, items, true, ctx);
    return;
  }

  const givenKey = request.kind === 'key' ? request.projectKey : undefined;
  const picked = request.kind === 'prompt' ? await chooseTargets(target, items, ctx) : undefined;
  const targets = picked ?? [target];
  // Folders picked in the tree join what is already linked; a plain 'sonar link <key>' replaces it.
  const monorepo = picked !== undefined;

  const links = await chooseLinks(
    givenKey,
    targets,
    { monorepo, announce: targets.length > 1, items },
    ctx,
  );
  if (links.length > 0) {
    await saveLinks(target, links, items, monorepo, ctx);
  }
}

async function saveLinks(
  target: LinkTarget,
  links: readonly ProjectLink[],
  items: readonly ConfigItem[],
  keepOthers: boolean,
  ctx: CommandAuthenticatedInvocationContext,
): Promise<void> {
  const linked = links.map(({ projectRoot, projectKey }) =>
    linkItem(ctx.auth, target.targetDir, projectRoot, projectKey),
  );
  // A plain link replaces the others, but a relinked folder keeps its entry's extra fields.
  const kept = keepOthers
    ? items
    : items.filter((existing) => linked.some((item) => item.root === existing.root));
  const updated = linked.reduce<ConfigItem[]>(
    (current, item) => withLink(current, item),
    [...kept],
  );
  await sharedProjectConfigFile.writeItems(target.targetDir, updated);
  reportLinked(ctx.console, target, links, items, updated);
}

/**
 * The project for each target, prompting folder by folder; targets whose existing link is kept
 * are left out. Nothing is written yet, so leaving a later prompt saves none of them.
 */
async function chooseLinks(
  givenKey: string | undefined,
  targets: readonly LinkTarget[],
  options: { monorepo: boolean; announce: boolean; items: readonly ConfigItem[] },
  ctx: CommandAuthenticatedInvocationContext,
): Promise<ProjectLink[]> {
  if (targets.length === 0) {
    return [];
  }
  const [{ targetDir, projectRoot }, ...rest] = targets;
  if (options.announce) {
    ctx.console.info(`Choosing the project for ${relativeProjectPath(targetDir, projectRoot)}`);
  }
  const projectKey =
    givenKey ?? (await chooseProjectKey(projectRoot, options.monorepo, options.items, ctx));
  const chosen = projectKey === null ? [] : [{ projectRoot, projectKey }];
  // The next folder's prompts start only once this one is settled.
  return [...chosen, ...(await chooseLinks(givenKey, rest, options, ctx))];
}
