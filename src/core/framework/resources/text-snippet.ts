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

import { rm } from 'node:fs/promises';

import { CommandFailedError } from '@/core/commands/command-error.ts';

import type { AppliedResource, IntegrationContext, MaybePromise } from '../features/types.ts';
import {
  type BaseResourceOptions,
  detectEol,
  hasRequiredPermissions,
  includesIgnoringEol,
  type PathResolver,
  readTextFile,
  type RemovableResource,
  resolvePath,
  type ResourceDeclaration,
  type ResourceIdentity,
  toEol,
  writeFileIfChanged,
} from './common.ts';

export interface TextSnippetResourceOptions extends BaseResourceOptions {
  targetPath: PathResolver;
  content: string | ((context: IntegrationContext) => MaybePromise<string>);
  executable?: boolean;
  startMarker: string;
  endMarker?: string;
}

export function textSnippet(options: TextSnippetResourceOptions): ResourceDeclaration {
  return new TextSnippet(options);
}

export class TextSnippet implements ResourceDeclaration {
  readonly id: string;
  readonly displayName?: string;
  readonly resourceType = 'text-snippet';
  readonly version?: string;

  private readonly remover: RemovableResource;

  constructor(private readonly options: TextSnippetResourceOptions) {
    this.id = options.id;
    this.displayName = options.displayName;
    this.version = options.version;
    this.remover = new TextSnippetRemover({
      id: options.id,
      version: options.version,
      targetPath: options.targetPath,
      startMarker: options.startMarker,
      endMarker: this.endMarker,
    });
  }

  async apply(context: IntegrationContext): Promise<AppliedResource> {
    const path = await resolvePath(context, this.options.targetPath);
    const content = await this.resolveContent(context);
    await writeFileIfChanged(
      path,
      await this.renderContent(path, content),
      this.options.executable,
    );
    return { id: this.id, resourceType: this.resourceType, version: this.version, path };
  }

  async isApplied(context: IntegrationContext): Promise<boolean> {
    const path = await resolvePath(context, this.options.targetPath);
    const existing = await readTextFile(path);
    if (existing === undefined) {
      return false;
    }
    const content = await this.resolveContent(context);
    const renderedContent = this.renderManagedBlock(content, detectEol(existing));
    return (
      includesIgnoringEol(existing, renderedContent) &&
      (await hasRequiredPermissions(path, this.options.executable))
    );
  }

  async remove(context: IntegrationContext): Promise<void> {
    await this.remover.remove(context);
  }

  private async resolveContent(context: IntegrationContext): Promise<string> {
    const { content } = this.options;
    return typeof content === 'function' ? content(context) : content;
  }

  private async renderContent(path: string, content: string): Promise<string> {
    const raw = (await readTextFile(path)) ?? '';
    const eol = detectEol(raw);
    const existing = raw;
    const managedBlock = this.renderManagedBlock(content, eol);

    const startIndex = existing.indexOf(this.startMarker);
    if (startIndex < 0) {
      return appendBlock(existing, managedBlock, eol);
    }

    // Replace the current block in place: from the start marker to the end marker, or to the end of
    // the file when the end marker is absent (older fragments were appended without one).
    const endIndex = existing.indexOf(this.endMarker, startIndex + this.startMarker.length);
    if (endIndex < 0) {
      return `${existing.slice(0, startIndex)}${managedBlock}${eol}`;
    }
    const blockEnd = endIndex + this.endMarker.length;
    return `${existing.slice(0, startIndex)}${managedBlock}${existing.slice(blockEnd)}`;
  }

  private renderManagedBlock(content: string, eol: string): string {
    const body = toEol(content.trimEnd(), eol);
    return [this.startMarker, body, this.endMarker].join(eol);
  }

  private get startMarker(): string {
    return this.options.startMarker;
  }

  private get endMarker(): string {
    return this.options.endMarker ?? `# sonar:end ${this.id}`;
  }
}

/**
 * Removes every managed block delimited by `startMarker`..`endMarker`, dropping the one adjacent line
 * ending on each side that was inserted with the block. A block whose start marker is present but
 * whose end marker is missing can be removed to the end of the content for older integrations
 * that wrote fragments without closing markers.
 */
function removeManagedBlocks(
  content: string,
  startMarker: string,
  endMarker: string,
  eol: string,
  requireEndMarker: boolean,
): string {
  let result = content;
  let startIndex = result.indexOf(startMarker);
  while (startIndex >= 0) {
    const bodyStart = startIndex + startMarker.length;
    const endIndex = result.indexOf(endMarker, bodyStart);
    if (requireEndMarker) {
      if (endIndex < 0) break;
      const nextStart = result.indexOf(startMarker, bodyStart);
      if (nextStart >= 0 && nextStart < endIndex) {
        startIndex = nextStart;
        continue;
      }
    }
    const blockEnd = endIndex >= 0 ? endIndex + endMarker.length : result.length;

    const removed = removeBlock(result, startIndex, blockEnd, eol);
    result = removed.content;
    startIndex = result.indexOf(startMarker, requireEndMarker ? removed.resumeAt : 0);
  }
  return result;
}

function removeBlock(
  content: string,
  start: number,
  end: number,
  eol: string,
): { content: string; resumeAt: number } {
  const before = sliceBefore(content, start, eol);
  const after = sliceAfter(content, end, eol);
  const separator =
    before.length > 0 && after.length > 0 && !before.endsWith(eol) && !after.startsWith(eol)
      ? eol
      : '';
  return { content: before + separator + after, resumeAt: before.length + separator.length };
}

/** Slices `[0, index)`, dropping one trailing `eol` if present immediately before `index`. */
function sliceBefore(content: string, index: number, eol: string): string {
  return content.slice(0, index - (content.endsWith(eol, index) ? eol.length : 0));
}

/** Slices `[index, end)`, skipping one leading `eol` if present at `index`. */
function sliceAfter(content: string, index: number, eol: string): string {
  return content.slice(index + (content.startsWith(eol, index) ? eol.length : 0));
}

function appendBlock(existing: string, block: string, eol: string): string {
  if (existing.length === 0) {
    return `${block}${eol}`;
  }
  return `${existing.trimEnd()}${eol}${eol}${block}${eol}`;
}

export interface TextSnippetRemoverOptions {
  id: string;
  version?: string;
  targetPath: PathResolver;
  startMarker: string;
  endMarker: string;
}

export function textSnippetRemover(
  options: TextSnippetRemoverOptions,
): ResourceIdentity & RemovableResource {
  return new TextSnippetRemover(options);
}

class TextSnippetRemover implements RemovableResource {
  readonly id: string;
  readonly version?: string;
  readonly resourceType = 'text-snippet';

  constructor(private readonly options: TextSnippetRemoverOptions) {
    this.id = options.id;
    this.version = options.version;
  }

  async remove(context: IntegrationContext): Promise<void> {
    const path = await resolvePath(context, this.options.targetPath);
    await removeTextSnippet(path, this.options.startMarker, this.options.endMarker, {
      requireEndMarker: false,
    });
  }
}

export async function removeTextSnippet(
  path: string,
  startMarker: string,
  endMarker: string,
  { requireEndMarker = true } = {},
): Promise<void> {
  if (!startMarker || !endMarker) {
    throw new CommandFailedError('Text snippet start and end markers must not be empty.');
  }
  const existing = await readTextFile(path);
  if (existing === undefined) {
    return;
  }
  const eol = detectEol(existing);
  const updated = removeManagedBlocks(existing, startMarker, endMarker, eol, requireEndMarker);
  if (updated !== existing) {
    if (updated.trim().length === 0) {
      await rm(path);
    } else {
      await writeFileIfChanged(path, updated);
    }
  }
}
