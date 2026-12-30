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

import { randomUUID } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import { isAncestorOrSelf } from '@/core/io/fs-utils.ts';

import type { AppliedResource, IntegrationContext, MaybePromise } from '../features/types.ts';
import {
  type BaseResourceOptions,
  equalsIgnoringEol,
  EXECUTE_BITS,
  hasRequiredPermissions,
  type PathResolver,
  readTextFile,
  type RemovableResource,
  resolvePath,
  type ResourceDeclaration,
  type ResourceIdentity,
  writeFileIfChanged,
} from './common.ts';

const DEFAULT_FILE_MODE = 0o644;

export interface PlatformSpecificContent {
  windows: string;
  unix: string;
}

export type WholeFileContent =
  string | PlatformSpecificContent | ((context: IntegrationContext) => MaybePromise<string>);

export interface WholeFileResourceOptions extends WholeFileRemoverOptions {
  content: WholeFileContent;
  executable?: boolean;
  requiresForce?: boolean;
  /** Hint rendered (on a separate line) when refusing to overwrite an unmanaged file. */
  overwriteRemediationHint?: string;
}

export function wholeFile(options: WholeFileResourceOptions): ResourceDeclaration {
  return new WholeFileResource(options);
}

interface ExistingFile {
  text?: string;
  mode?: number;
}

// Missing files can be installed. Unsafe paths must be left alone, including on removal.
async function readExisting(path: string, root?: string): Promise<ExistingFile | null> {
  if (root === undefined) return { text: await readTextFile(path) };
  if (!isAncestorOrSelf(root, path)) return null;
  let current = root;
  for (const part of relative(root, path).split(sep)) {
    current = join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (!entry) return {};
    if (current === path ? !entry.isFile() : !entry.isDirectory()) return null;
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return null;
    return { text: await file.readFile('utf8'), mode: stat.mode & 0o777 };
  } finally {
    await file.close();
  }
}

// Publish by rename so replacing the destination with a symlink cannot redirect a write or chmod.
async function replaceFile(path: string, content: string, executable: boolean, mode?: number) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}`;
  const file = await open(temp, 'wx', mode ?? DEFAULT_FILE_MODE);
  try {
    try {
      await file.writeFile(content);
      if (process.platform !== 'win32') {
        const permissions = mode ?? (await file.stat()).mode;
        await file.chmod(permissions | (executable ? EXECUTE_BITS : 0));
      }
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export class WholeFileResource implements ResourceDeclaration {
  readonly id: string;
  readonly displayName?: string;
  readonly resourceType = 'whole-file';
  readonly version?: string;

  private readonly remover: RemovableResource;

  constructor(private readonly options: WholeFileResourceOptions) {
    this.id = options.id;
    this.displayName = options.displayName;
    this.version = options.version;
    this.remover = new WholeFileRemover(options);
  }

  async apply(context: IntegrationContext): Promise<AppliedResource> {
    const path = await resolvePath(context, this.options.targetPath);
    const content = await this.resolveContent(context);
    const existing = await readExisting(path, this.options.protectedRoot?.(context));
    if (!existing)
      throw new CommandFailedError(`Cannot install through a symlink or special file: ${path}`);
    this.assertOverwriteAllowed(path, content, context, existing.text);
    if (this.options.protectedRoot) {
      await replaceFile(path, content, this.options.executable === true, existing.mode);
    } else {
      await writeFileIfChanged(path, content, this.options.executable);
    }
    return { id: this.id, resourceType: this.resourceType, version: this.version, path };
  }

  async isApplied(context: IntegrationContext): Promise<boolean> {
    const path = await resolvePath(context, this.options.targetPath);
    const existing = await readExisting(path, this.options.protectedRoot?.(context));
    return (
      existing?.text !== undefined &&
      equalsIgnoringEol(existing.text, await this.resolveContent(context)) &&
      (await hasRequiredPermissions(path, this.options.executable))
    );
  }

  async remove(context: IntegrationContext): Promise<void> {
    await this.remover.remove(context);
  }

  private async resolveContent(context: IntegrationContext): Promise<string> {
    const { content } = this.options;
    if (typeof content === 'function') {
      return content(context);
    }
    if (typeof content === 'string') {
      return content;
    }
    return process.platform === 'win32' ? content.windows : content.unix;
  }

  private assertOverwriteAllowed(
    path: string,
    content: string,
    context: IntegrationContext,
    existing: string | undefined,
  ): void {
    if (
      existing === undefined ||
      equalsIgnoringEol(existing, content) ||
      this.options.requiresForce !== true ||
      context.force === true ||
      this.isManaged(existing)
    ) {
      return;
    }

    const label = this.displayName ?? this.id;
    throw new CommandFailedError(`A different ${label} already exists at ${path}.`, {
      remediationHint: this.options.overwriteRemediationHint,
    });
  }

  private isManaged(existing: string): boolean {
    const { managedMarker } = this.options;
    return managedMarker !== undefined && existing.includes(managedMarker);
  }
}

export interface WholeFileRemoverOptions extends BaseResourceOptions {
  targetPath: PathResolver;
  /** Refuse links and special files beneath this trusted root and replace the file atomically. */
  protectedRoot?: (context: IntegrationContext) => string;
  /** Identifies a Sonar-managed file for overwrite and removal. */
  managedMarker?: string;
}

export function wholeFileRemover(
  options: WholeFileRemoverOptions,
): ResourceIdentity & RemovableResource {
  return new WholeFileRemover(options);
}

class WholeFileRemover implements RemovableResource {
  readonly id: string;
  readonly version?: string;
  readonly resourceType = 'whole-file';

  constructor(private readonly options: WholeFileRemoverOptions) {
    this.id = options.id;
    this.version = options.version;
  }

  async remove(context: IntegrationContext): Promise<void> {
    const path = await resolvePath(context, this.options.targetPath);
    const existing = await readExisting(path, this.options.protectedRoot?.(context));
    if (existing?.text === undefined) {
      return;
    }
    if (
      this.options.managedMarker !== undefined &&
      !existing.text.includes(this.options.managedMarker)
    ) {
      return;
    }
    await rm(path);
  }
}
