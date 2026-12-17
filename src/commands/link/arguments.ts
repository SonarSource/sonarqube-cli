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

import { parseFolders } from '@/commands/init/options.ts';
import { InvalidOptionError } from '@/core/commands/command-error.ts';
import { isValidProjectKey } from '@/core/project-key.ts';

/** Options `sonar link` no longer supports; they are declared only to be rejected with a hint. */
export interface RemovedLinkOptions {
  /** `--path` takes an optional value, so a bare `--path` arrives as `true`. */
  path?: string | boolean;
  monorepo?: boolean;
}

/** A folder linked to the project it names, as `sonar init` takes it. */
export interface FolderLink {
  /** Forward-slash path relative to `projectRoot` of the request, `.` for the root itself. */
  path: string;
  projectKey: string;
  /** The argument as typed, so errors name what the user wrote rather than the normalized path. */
  argument: string;
}

export type LinkRequest =
  /** Nothing named: the project and the folders are chosen interactively. */
  | { kind: 'prompt' }
  /** A bare key links the repository root and replaces every other link. */
  | { kind: 'key'; projectKey: string }
  /** `<folder>=<key>` arguments each add or update their folder and keep the other links. */
  | {
      kind: 'folders';
      /** The git root of the folders, or the first folder outside git. */
      projectRoot: string;
      folders: FolderLink[];
    };

const FOLDER_SYNTAX = 'sonar link services/api=<key> services/web=<key>';

export function rejectRemovedLinkOptions(options: RemovedLinkOptions): void {
  if (options.path !== undefined || options.monorepo) {
    throw new InvalidOptionError(
      '--path and --monorepo are no longer supported.',
      `Name the folders instead: ${FOLDER_SYNTAX}`,
    );
  }
}

/** Resolves the arguments before any prompt, server call or write, so a malformed request changes nothing. */
export function parseLinkArguments(args: readonly string[], cwd = process.cwd()): LinkRequest {
  if (args.length === 0) {
    return { kind: 'prompt' };
  }
  const named = args.filter((arg) => arg.includes('='));
  if (named.length === 0) {
    return { kind: 'key', projectKey: parseBareKey(args) };
  }
  if (named.length < args.length) {
    throw new InvalidOptionError(
      'A project key and <folder>=<key> arguments cannot be combined: the key replaces every link, the folders keep the others.',
      `Name every folder: ${FOLDER_SYNTAX}. Use .=<key> for the repository root.`,
    );
  }
  const { projectRoot, folders } = parseFolders(args, cwd);
  return {
    kind: 'folders',
    projectRoot,
    folders: folders.map(({ path, projectKey }, index) => {
      if (projectKey === undefined) {
        // `parseFolders` leaves a key off when what follows the last `=` looks like a path.
        throw new InvalidOptionError(
          `'${args[index]}' does not name a project key after '='.`,
          `Use <folder>=<key>, e.g. ${FOLDER_SYNTAX}`,
        );
      }
      return { path, projectKey, argument: args[index] };
    }),
  };
}

function parseBareKey(args: readonly string[]): string {
  if (args.length > 1) {
    throw new InvalidOptionError(
      `Only one project key can be given (got ${args.length}).`,
      `To link several folders, name each one: ${FOLDER_SYNTAX}`,
    );
  }
  const [key] = args;
  if (!isValidProjectKey(key)) {
    throw new InvalidOptionError(
      `'${key}' is not a valid project key.`,
      `To link a folder, name its project: ${FOLDER_SYNTAX}`,
    );
  }
  return key;
}
