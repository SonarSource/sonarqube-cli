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

import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import { SHARED_PROJECT_CONFIG_FILE_NAME } from '@/core/config-constants.ts';
import { shellQuote } from '@/core/host/shell-quote.ts';
import { pathComparisonKey } from '@/core/io/fs-utils.ts';
import logger from '@/core/observability/logger.ts';
import {
  linkItem,
  relativeProjectPath,
  resolveConfigDir,
  resolveProjectTarget,
  withLink,
} from '@/core/project-discovery/link-target.ts';
import {
  InvalidSharedProjectConfigError,
  sharedProjectConfigFile,
  throwOnInvalidConfig,
} from '@/core/project-discovery/shared-project-config.ts';
import type { SonarHttpClient } from '@/core/server/http-client.ts';
import { QualityGatesClient } from '@/core/server/quality-gates.ts';
import type { Console } from '@/core/ui/console.ts';

/** Follows a `sonar link` hint: a plain link replaces the other links, which init would keep. */
export const KEEP_OTHER_LINKS_NOTE = `That replaces the other links in ${SHARED_PROJECT_CONFIG_FILE_NAME}; name the folder, as in 'sonar link .=<key>', to keep them.`;

/** `<folder>=<key>`, quoted as one word only when a part needs it: `=` is safe inside a word. */
function folderArgument(path: string, projectKey: string): string {
  const argument = `${path}=${projectKey}`;
  // `shellQuote` quotes any `=`, so only the parts decide whether the word needs quotes.
  const plain = shellQuote(path) === path && shellQuote(projectKey) === projectKey;
  return plain ? argument : shellQuote(argument);
}

/** A folder argument adds the link to the existing ones; a bare key replaces them all. */
function usesFolderArgument(path: string, monorepo: boolean): boolean {
  return monorepo || path !== '.';
}

/** The command adds the link to the existing ones for a folder or with `monorepo`; a bare key replaces them all. */
export function linkCommand(
  projectKey: string,
  path: string,
  runFrom: string | undefined,
  monorepo = false,
): string {
  const argument = usesFolderArgument(path, monorepo)
    ? folderArgument(path, projectKey)
    : shellQuote(projectKey);
  const link = `sonar link ${argument}`;
  // Windows PowerShell 5.1, the default shell there, has no `&&`.
  const separator = process.platform === 'win32' ? '; ' : ' && ';
  return runFrom === undefined ? link : `cd ${shellQuote(runFrom)}${separator}${link}`;
}

/** The mapping could not be saved; `remediationHint` says how to finish with `sonar link`. */
export class MappingWriteError extends CommandFailedError {
  constructor(message: string, remediationHint: string) {
    super(message, { remediationHint });
    this.name = 'MappingWriteError';
  }
}

/**
 * The `sonar link` command that maps `projectKey` to `projectRoot`, prefixed with a `cd` when it has
 * to run from another repository than the current directory's.
 */
export async function linkCommandFor(
  projectKey: string,
  projectRoot: string,
  monorepo = false,
): Promise<string> {
  const { targetDir } = await resolveProjectTarget(projectRoot);
  const { targetDir: linkRoot } = await resolveConfigDir(process.cwd());
  const path = relativeProjectPath(targetDir, projectRoot);
  // Folder arguments are relative to the current directory, so they run from the repository root.
  const needsCd =
    linkRoot !== targetDir ||
    (usesFolderArgument(path, monorepo) &&
      pathComparisonKey(process.cwd()) !== pathComparisonKey(targetDir));
  return linkCommand(projectKey, path, needsCd ? targetDir : undefined, monorepo);
}

const PROJECT_ORIGIN_LEAD = { created: 'Created', found: 'Found' } as const;

/**
 * The project already exists on the server by now, so a failure here has to say how to finish.
 * The link always joins the existing ones; `monorepo` only makes the hint name the folder, even for the root.
 */
export async function writeMapping(
  auth: ResolvedAuth,
  projectKey: string,
  projectRoot: string,
  console: Console,
  origin: keyof typeof PROJECT_ORIGIN_LEAD,
  monorepo = false,
): Promise<void> {
  const target = await resolveProjectTarget(projectRoot);

  try {
    // Only this directory's link is set, so onboarding one directory never drops the others.
    const items = await sharedProjectConfigFile.readItems(target.targetDir, throwOnInvalidConfig);
    const item = linkItem(auth, target.targetDir, target.projectRoot, projectKey);
    const replaced = items.find((existing) => existing.root === item.root);
    await sharedProjectConfigFile.writeItems(target.targetDir, withLink(items, item));
    const replacedKey = replaced?.entry.projectKey;
    // Re-mapping the same key only refreshes the recorded connection, so there is nothing to warn about.
    if (replacedKey !== undefined && replacedKey !== projectKey) {
      console.warn(
        `Replacing the mapping of this directory to '${replacedKey}' in ${SHARED_PROJECT_CONFIG_FILE_NAME}.`,
      );
    }
  } catch (error) {
    // A config file that cannot be read is a failed save, so it gets the `sonar link` hint below.
    if (
      error instanceof CommandFailedError &&
      !(error instanceof InvalidSharedProjectConfigError)
    ) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    const command = await linkCommandFor(projectKey, projectRoot, monorepo);
    const path = relativeProjectPath(target.targetDir, projectRoot);
    const note = usesFolderArgument(path, monorepo) ? '' : `\n${KEEP_OTHER_LINKS_NOTE}`;
    throw new MappingWriteError(
      `${PROJECT_ORIGIN_LEAD[origin]} project '${projectKey}', but could not save ${SHARED_PROJECT_CONFIG_FILE_NAME}: ${reason}`,
      `Fix the file, then map the project by running:\n  ${command}${note}`,
    );
  }
}

export function reportProjectCreated(console: Console, projectKey: string): void {
  console.success(`Created project '${projectKey}' and saved ${SHARED_PROJECT_CONFIG_FILE_NAME}.`);
}

export function serverBaseUrl(auth: ResolvedAuth): string {
  return auth.serverUrl.replace(/\/$/, '');
}

export function projectDashboardUrl(auth: ResolvedAuth, projectKey: string): string {
  return dashboardUrlOn(serverBaseUrl(auth), projectKey);
}

/** For a project that lives on a server other than the active one. */
export function dashboardUrlOn(serverUrl: string, projectKey: string): string {
  return `${serverUrl.replace(/\/$/, '')}/project/overview?id=${encodeURIComponent(projectKey)}`;
}

export async function showAnalysisResults(
  api: SonarHttpClient,
  projectKey: string,
  console: Console,
  noResultsNote?: string,
): Promise<void> {
  const status = await new QualityGatesClient(api).getProjectStatus({ projectKey }).match(
    (value) => value?.status ?? 'NONE',
    (error) => {
      logger.debug(`Could not read the quality gate of '${projectKey}': ${error.message}`);
      return 'UNKNOWN' as const;
    },
  );
  if (status === 'UNKNOWN') {
    console.print('Could not fetch the analysis results.');
  } else if (status === 'NONE') {
    if (noResultsNote) {
      console.print(noResultsNote);
    }
  } else {
    console.print(
      `Quality gate: ${status === 'OK' ? 'passed' : 'failed'}. See: sonar quality-gate status -p ${projectKey}`,
    );
  }
}
