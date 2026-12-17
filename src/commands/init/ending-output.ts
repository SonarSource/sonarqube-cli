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

// The closing blocks of the runs that do not end on a single project: several folders, a stopped
// setup and a dry run. Each ends with next steps and a last line that states the outcome.

import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { cloudRegionFromUrl, cloudRegionToUrl } from '@/core/server/sonarcloud-region.ts';
import type { Console, PhaseItem } from '@/core/ui/console.ts';

import { type InitOutcome, isDryRunRootResult, type MonorepoRootResult } from './init-outcome.ts';
import {
  agentsAreSetUp,
  type InitRunChanges,
  PUSH_ANALYSIS,
  renderSummaryBlock,
  SERVER_ANALYSIS,
} from './single-project-output.ts';
import { serverBaseUrl } from './steps/mapping.ts';

const NEXT_STEPS = "What's next";
const MONOREPO_ANALYSIS = 'Monorepo projects are analyzed in CI.';
const SERVER_ANALYSIS_NOW = 'No analysis yet. Results come from CI.';
const MONOREPO_CI_DOCS =
  'https://docs.sonarsource.com/sonarqube-cloud/advanced-setup/monorepo-support';

/** Where to create or join an organization on the region that was signed in to, else the US one. */
export function createOrganizationUrl(serverUrl?: string): string {
  const region = (serverUrl && cloudRegionFromUrl(serverUrl)) || 'us';
  return `${cloudRegionToUrl(region)}/create-organization`;
}

/** The user stopped before a project or an organization existed: say how to carry on. */
export function renderStopped(
  outcome: Extract<InitOutcome, { kind: 'declined' | 'no-organization' }>,
  console: Console,
  changes: InitRunChanges,
): void {
  const declined = outcome.kind === 'declined';
  const steps = declined
    ? ["Run 'sonar init' again when you're ready to set up a project"]
    : [
        `Create or join an organization, then run 'sonar init' again: ${createOrganizationUrl(outcome.serverUrl)}`,
      ];
  if (!agentsAreSetUp(changes)) {
    steps.push(
      `Run sonar integrate for secrets scanning${declined ? ' in your coding agents' : ''}. It works without ${declined ? 'a project' : 'an organization'}`,
    );
  }
  console.note(steps, NEXT_STEPS, { wrap: true });
  console.info(
    declined ? 'Setup stopped. No project was set up.' : 'Setup stopped at Organization.',
  );
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function incomplete(setUp: number, total: number): string {
  return `Setup incomplete. ${setUp} of ${plural(total, 'folder')} set up.`;
}

/** What the run did to the folders it was given; `changed` are the ones it wrote a link for. */
interface FolderCounts {
  created: number;
  linked: number;
  configured: number;
  changed: number;
  setUp: number;
  total: number;
}

function countFolders(roots: readonly MonorepoRootResult[]): FolderCounts {
  const count = (kind: MonorepoRootResult['kind']) =>
    roots.filter((root) => root.kind === kind).length;
  const [created, linked, configured] = [count('bound'), count('linked'), count('configured')];
  return {
    created,
    linked,
    configured,
    changed: created + linked,
    setUp: created + linked + configured,
    total: roots.length,
  };
}

function summaryItems({ created, linked, configured, changed, setUp }: FolderCounts): PhaseItem[] {
  const counts = [
    ...(created ? [`${created} created`] : []),
    ...(linked ? [`${linked} linked`] : []),
    ...(configured ? [`${configured} already configured`] : []),
  ];
  return [
    { text: `${plural(setUp, 'SonarQube project')}: ${counts.join(', ')}`, status: 'done' },
    { text: `Saved .sonar-config.json (${plural(changed, 'folder')})`, status: 'done' },
  ];
}

/** A run that wrote nothing has no config file to commit, and no coding agents to suggest. */
function nextSteps(server: boolean, changed: number, changes: InitRunChanges): string[] {
  if (changed === 0) {
    return [server ? SERVER_ANALYSIS : PUSH_ANALYSIS];
  }
  const integrate = agentsAreSetUp(changes) ? '' : ' Run sonar integrate to set up coding agents.';
  return [
    `Commit .sonar-config.json.${integrate}`,
    server
      ? SERVER_ANALYSIS
      : `Add SonarQube analysis for each folder to your CI: ${MONOREPO_CI_DOCS}`,
  ];
}

/** Only a run that set up every folder ends on success; a partial one ends on an info line. */
function lastLine(console: Console, counts: FolderCounts, changes: InitRunChanges): void {
  if (counts.setUp < counts.total) {
    console.info(incomplete(counts.setUp, counts.total));
  } else if (counts.changed > 0) {
    console.outro(`Setup complete. ${plural(counts.setUp, 'SonarQube project')}.`);
  } else {
    console.outro(
      changes.agents === 'success'
        ? 'Setup complete. Coding agents configured.'
        : 'Already set up. Nothing changed.',
    );
  }
}

/**
 * Closes a run over several folders, after the per-folder table. The blocks count the folders that
 * are set up; a folder that failed or was left out only shows in the table and in the last line.
 */
export function renderMonorepoClosing(
  roots: readonly MonorepoRootResult[],
  auth: ResolvedAuth,
  console: Console,
  changes: InitRunChanges,
): void {
  const counts = countFolders(roots);
  if (counts.setUp === 0) {
    console.info(incomplete(0, counts.total));
    return;
  }
  const server = auth.connectionType === 'on-premise';
  if (counts.changed > 0) {
    console.phase('Analysis', [
      { text: server ? SERVER_ANALYSIS_NOW : MONOREPO_ANALYSIS, status: 'info' },
    ]);
    renderSummaryBlock(auth, console, changes, summaryItems(counts));
  }
  if (auth.orgKey && !server) {
    console.print(
      `Projects: ${serverBaseUrl(auth)}/organizations/${encodeURIComponent(auth.orgKey)}/projects`,
    );
  }
  console.note(nextSteps(server, counts.changed, changes), NEXT_STEPS, { wrap: true });
  lastLine(console, counts, changes);
}

/** A preview that would write something ends on how to apply it; every preview says nothing changed. */
export function renderDryRunClosing(outcome: InitOutcome, console: Console): void {
  const applies =
    outcome.kind === 'dry-run' ||
    (outcome.kind === 'monorepo' && outcome.roots.some(isDryRunRootResult));
  if (applies) {
    console.note(['Run without --dry-run to apply'], NEXT_STEPS);
  }
  console.info('Dry run complete. Nothing was changed.');
}
