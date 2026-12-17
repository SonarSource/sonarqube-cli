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
import { SHARED_PROJECT_CONFIG_FILE_NAME } from '@/core/config-constants.ts';
import type { Console } from '@/core/ui/console.ts';

import { renderMonorepoClosing, renderStopped } from './ending-output.ts';
import {
  type DryRunAction,
  type DryRunRootResult,
  type InitOutcome,
  isDryRunRootResult,
  type MonorepoRootResult,
} from './init-outcome.ts';
import { type InitRunChanges, renderSingleProjectOutcome } from './single-project-output.ts';
import { warnUnassigned } from './steps/bound-projects.ts';
import { type LinkedProjectIssue, reportLinkedProjectIssues } from './steps/linked-projects.ts';
import { dashboardUrlOn, projectDashboardUrl } from './steps/mapping.ts';

const NO_MONOREPO_ROOTS = [
  'No project root is mapped in .sonar-config.json, so nothing was changed.',
  'Name the folders: sonar init <folder> <folder>..., optionally with <folder>=<project key>.',
];
const MONOREPO_RESUME =
  "To resume, run 'sonar init' again with the same folders: folders that are already set up are left as they are.";

/** In display order; a root belongs to the section of its outcome, so a line does not repeat it. */
const MONOREPO_SECTIONS: { title: string; kinds: MonorepoRootResult['kind'][] }[] = [
  { title: 'Created and bound to the repository', kinds: ['bound'] },
  { title: 'Mapped to the existing project', kinds: ['linked'] },
  { title: 'Already configured', kinds: ['configured'] },
  // The warnings printed while checking the roots say why a root was left as it is.
  { title: 'Skipped', kinds: ['skipped', 'unavailable', 'conflict'] },
  { title: 'Failed', kinds: ['failed'] },
];

const UNAVAILABLE_REASONS = {
  missing: 'not found on the remote',
  'other-org': 'in another organization or not accessible',
  unverified: 'could not be checked',
} as const;

function describeMonorepo(
  roots: readonly MonorepoRootResult[],
  auth: ResolvedAuth | undefined,
  dryRun: boolean,
): string[] {
  const lines = ['', dryRun ? 'Monorepo onboarding preview:' : 'Monorepo onboarding summary:'];
  lines.push(...roots.filter(isDryRunRootResult).map(describeDryRunRootResult));
  for (const { title, kinds } of MONOREPO_SECTIONS) {
    const matching = roots.filter((root) => kinds.includes(root.kind));
    if (matching.length > 0) {
      // A real run would fail on these roots too, which a plain "Failed" would not say of a preview.
      const heading = dryRun && title === 'Failed' ? 'Would fail' : title;
      lines.push(
        `  ${heading} (${matching.length}):`,
        ...matching.map((root) => `    ${describeMonorepoRoot(root, auth)}`),
      );
    }
  }
  // A dry run ran nothing, so there is nothing to resume: the closing line says how to apply it.
  // A missing project or a conflicting key stays as it is until the file or the command changes.
  if (!dryRun && roots.some((root) => root.kind === 'skipped' || root.kind === 'failed')) {
    lines.push(MONOREPO_RESUME);
  }
  return lines;
}

function describeDryRunRootResult(root: DryRunRootResult): string {
  return root.kind === 'would-bind'
    ? `Would create project '${root.projectKey}' for ${root.path}, bound to the repository`
    : `Would link ${root.path} to the existing project '${root.projectKey}'`;
}

/** The dashboard link sits on the root's own line, so the summary does not repeat each project. */
function describeMonorepoRoot(root: MonorepoRootResult, auth: ResolvedAuth | undefined): string {
  switch (root.kind) {
    case 'configured':
    case 'linked':
    case 'bound': {
      const line = `${root.path}: ${root.projectKey}`;
      // A configured root may be recorded for another server than the active one.
      if (root.serverUrl) {
        return `${line} - ${dashboardUrlOn(root.serverUrl, root.projectKey)}`;
      }
      return auth ? `${line} - ${projectDashboardUrl(auth, root.projectKey)}` : line;
    }
    case 'would-link':
    case 'would-bind':
      return describeDryRunRootResult(root);
    case 'skipped':
      return root.path;
    case 'unavailable':
      return `${root.path}: ${root.projectKey} (${UNAVAILABLE_REASONS[root.problem]})`;
    case 'conflict':
      return `${root.path}: ${root.projectKey} (already mapped to '${root.recordedKey}')`;
    case 'failed':
      return `${root.path}: ${root.reason.replaceAll('\n', '\n      ')}`;
  }
}

function describeDryRun(action: DryRunAction): string[] {
  switch (action.type) {
    case 'link':
      return [
        `Would link this directory to the existing project '${action.projectKey}' in ${SHARED_PROJECT_CONFIG_FILE_NAME}.`,
      ];
    case 'bind': {
      const destination = action.organization
        ? `in organization '${action.organization}'`
        : 'on SonarQube Server';
      return [
        `Would create a project bound to the repository '${action.repositorySlug}' ${destination}, and save it in ${SHARED_PROJECT_CONFIG_FILE_NAME}.`,
        ...(action.authorizationNeeded
          ? [
              action.organization
                ? `Organization '${action.organization}' is not linked to your DevOps platform yet: that would first be authorized in the browser.`
                : 'A DevOps platform personal access token would first be connected in the browser.',
            ]
          : []),
      ];
    }
  }
}

function describe(outcome: InitOutcome, auth: ResolvedAuth | undefined, dryRun: boolean): string[] {
  switch (outcome.kind) {
    case 'dry-run':
      return describeDryRun(outcome.action);
    case 'complete': {
      const noun = outcome.projectKeys.length === 1 ? 'project' : 'projects';
      const keys = outcome.projectKeys.map((key) => `'${key}'`).join(', ');
      return [
        ...(outcome.projectKeys.length > 0
          ? [
              `This directory is already linked to the SonarQube ${noun} ${keys} in .sonar-config.json.`,
            ]
          : []),
        ...(outcome.issues.length > 0 || outcome.unassignedKeys?.length
          ? []
          : ['Already set up. Nothing changed.']),
      ];
    }
    case 'linked':
    case 'bound':
      return [];
    // A real run says how to carry on in `renderStopped`; a preview never asks, so it keeps the plain fact.
    case 'declined':
      return dryRun ? ['No project was created.'] : [];
    case 'no-organization':
      return dryRun ? ['No organization was created.'] : [];
    case 'monorepo':
      return describeMonorepo(outcome.roots, auth, dryRun);
    case 'no-monorepo-roots':
      return NO_MONOREPO_ROOTS;
  }
}

/** Prints final output after the optional coding-agent setup. */
export function renderInitOutcome(
  outcome: InitOutcome,
  auth: ResolvedAuth | undefined,
  console: Console,
  dryRun = false,
  changes: InitRunChanges = {},
): void {
  if (!dryRun && auth && renderSingleProjectOutcome(outcome, auth, console, changes)) return;
  for (const line of describe(outcome, auth, dryRun)) {
    console.print(line);
  }
  if (outcome.kind === 'complete') {
    warnUnassigned(outcome.unassignedKeys ?? [], console);
  }
  if (auth) {
    reportLinkedProjectIssues(linkedProjectIssues(outcome), auth, console);
    renderProjectDashboards(outcome, auth, console);
  }
  if (!dryRun) {
    renderEnding(outcome, auth, console, changes);
  }
}

/** The next steps and last line of the runs that do not end on a single project. */
function renderEnding(
  outcome: InitOutcome,
  auth: ResolvedAuth | undefined,
  console: Console,
  changes: InitRunChanges,
): void {
  if (outcome.kind === 'declined' || outcome.kind === 'no-organization') {
    renderStopped(outcome, console, changes);
  } else if (outcome.kind === 'monorepo' && auth) {
    renderMonorepoClosing(outcome.roots, auth, console, changes);
  }
}

/** A monorepo reports its own problems when it finds them, before it onboards anything. */
function linkedProjectIssues(outcome: InitOutcome): readonly LinkedProjectIssue[] {
  return outcome.kind === 'complete' ? outcome.issues : [];
}

function mappedProjectKeys(outcome: InitOutcome): readonly string[] {
  switch (outcome.kind) {
    case 'complete':
      return outcome.projectKeys;
    case 'linked':
    case 'bound':
      return [outcome.projectKey];
    case 'dry-run': // Nothing was mapped, so there is no dashboard to link.
    case 'monorepo': // Each root's link is already on its summary line.
    case 'declined':
    case 'no-organization':
    case 'no-monorepo-roots':
      return [];
  }
}

/**
 * Printed once per successful run, whichever path it took, and by no step. A run that left no
 * project mapped (declined, or not run yet) prints nothing.
 */
export function renderProjectDashboards(
  outcome: InitOutcome,
  auth: ResolvedAuth,
  console: Console,
): void {
  const keys = mappedProjectKeys(outcome);
  for (const key of keys) {
    const label = keys.length === 1 ? 'Project dashboard' : `Project dashboard (${key})`;
    console.print(`${label}: ${projectDashboardUrl(auth, key)}`);
  }
}

export function showWorkspaceHint(console: Console): void {
  console.info(
    'This repo may have several projects. Name the folders: sonar init services/api services/web',
  );
}
