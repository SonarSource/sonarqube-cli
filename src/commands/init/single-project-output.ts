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
import { dim } from '@/core/ui/colors.ts';
import type { Console, PhaseItem } from '@/core/ui/console.ts';

import type { InitOutcome } from './init-outcome.ts';
import type { GeneratedCiPipeline } from './steps/ci-pipeline.ts';
import type { AgentSetupResult } from './steps/integrate.ts';
import { projectDashboardUrl } from './steps/mapping.ts';

export interface InitRunChanges {
  signedIn?: boolean;
  pipeline?: GeneratedCiPipeline;
  login?: string | null;
  agents?: AgentSetupResult;
}

export const SERVER_ANALYSIS = 'Ask your SonarQube admin to add SonarQube analysis to your CI.';
export const PUSH_ANALYSIS = 'Push a commit or open a pull request to start a new analysis.';
const UNKNOWN_ANALYSIS =
  'Could not check whether SonarQube Cloud can analyze this project automatically. If no analysis starts within a few minutes, add SonarQube analysis to your pipeline: https://docs.sonarsource.com/sonarqube-cloud/advanced-setup/ci-based-analysis/overview/';
const CI_ANALYSIS =
  'This project should be analyzed in CI. Add SonarQube analysis to your pipeline: https://docs.sonarsource.com/sonarqube-cloud/advanced-setup/ci-based-analysis/overview/';

/** Several-project and incomplete runs retain their own summary and warnings. */
export function renderSingleProjectOutcome(
  outcome: InitOutcome,
  auth: ResolvedAuth,
  console: Console,
  changes: InitRunChanges,
): boolean {
  if (outcome.kind === 'complete') return renderComplete(outcome, auth, console, changes);
  if (outcome.kind !== 'linked' && outcome.kind !== 'bound') return false;

  const automatic =
    outcome.kind === 'bound' &&
    outcome.automaticAnalysis === 'eligible' &&
    auth.connectionType === 'cloud';
  const analysis = analysisGuidance(outcome, auth, changes.pipeline);
  console.phase('Analysis', [
    {
      text: automatic ? 'Automatic analysis started on SonarQube Cloud' : analysis,
      status: automatic ? 'done' : 'info',
    },
  ]);
  renderSummary(outcome, auth, console, changes);
  console.print(`Project dashboard: ${projectDashboardUrl(auth, outcome.projectKey)}`);
  const integrate = agentsAreSetUp(changes) ? '' : ' Run sonar integrate to set up coding agents.';
  const pipelineFile = changes.pipeline ? ' and ' + changes.pipeline.path : '';
  console.note(
    [`Commit .sonar-config.json${pipelineFile}.${integrate}`, ...(automatic ? [] : [analysis])],
    "What's next",
    { wrap: true },
  );
  console.outro(completionMessage(outcome, automatic));
  return true;
}

function analysisGuidance(
  outcome: Extract<InitOutcome, { kind: 'linked' | 'bound' }>,
  auth: ResolvedAuth,
  pipeline: GeneratedCiPipeline | undefined,
): string {
  if (pipeline) return `CI analysis is configured in ${pipeline.path}. ${pipeline.nextSteps}`;
  if (auth.connectionType === 'on-premise') return SERVER_ANALYSIS;
  if (outcome.kind === 'linked') return PUSH_ANALYSIS;
  return outcome.automaticAnalysis === 'unknown' ? UNKNOWN_ANALYSIS : CI_ANALYSIS;
}

function completionMessage(
  outcome: Extract<InitOutcome, { kind: 'linked' | 'bound' }>,
  automatic: boolean,
): string {
  if (automatic) return 'Setup complete. Results in a few minutes.';
  if (outcome.kind === 'bound') return `Setup complete. Created project ${outcome.projectKey}.`;
  return `Setup complete. Linked to ${outcome.projectKey}.`;
}

function renderComplete(
  outcome: Extract<InitOutcome, { kind: 'complete' }>,
  auth: ResolvedAuth,
  console: Console,
  changes: InitRunChanges,
): boolean {
  if (outcome.projectKeys.length !== 1 || outcome.issues.length || outcome.unassignedKeys?.length) {
    return false;
  }
  const destination = auth.orgKey ? 'organization ' + auth.orgKey : auth.serverUrl;
  console.print(`Signed in to ${destination}.`);
  console.print(
    `This directory is already linked to the SonarQube project '${outcome.projectKeys[0]}' in .sonar-config.json.`,
  );
  console.print(`Project dashboard: ${projectDashboardUrl(auth, outcome.projectKeys[0])}`);
  console.print(auth.connectionType === 'on-premise' ? SERVER_ANALYSIS : PUSH_ANALYSIS);
  console.outro(
    changes.agents === 'success'
      ? 'Setup complete. Coding agents configured.'
      : 'Already set up. Nothing changed.',
  );
  return true;
}

function renderSummary(
  outcome: Extract<InitOutcome, { kind: 'linked' | 'bound' }>,
  auth: ResolvedAuth,
  console: Console,
  changes: InitRunChanges,
): void {
  renderSummaryBlock(auth, console, changes, [
    {
      text:
        outcome.kind === 'bound'
          ? `Created project '${outcome.projectKey}'`
          : `Linked to existing project '${outcome.projectKey}'`,
      status: 'done',
    },
    { text: 'Saved .sonar-config.json', status: 'done' },
  ]);
}

/** Coding agents set up before this run or by it: `sonar integrate` is no next step then. */
export function agentsAreSetUp({ agents }: InitRunChanges): boolean {
  return agents === 'success' || agents === 'already_done';
}

/** The Summary block: what this run changed around the project `items`, then one muted line for what it left alone. */
export function renderSummaryBlock(
  auth: ResolvedAuth,
  console: Console,
  changes: InitRunChanges,
  projectItems: PhaseItem[],
): void {
  const items: PhaseItem[] = [...projectItems];
  if (changes.signedIn) items.unshift({ text: 'Signed in to SonarQube', status: 'done' });
  if (changes.pipeline) items.push({ text: `Generated ${changes.pipeline.path}`, status: 'done' });
  if (changes.agents === 'success')
    items.push({ text: 'Configured coding agents', status: 'done' });
  console.phase('Summary', items);
  const unchanged = [
    ...(!changes.signedIn
      ? [changes.login ? `active sign-in as ${changes.login}` : 'active sign-in']
      : []),
    ...(auth.orgKey && !changes.signedIn ? [`organization ${auth.orgKey}`] : []),
    ...(changes.agents === 'already_done' ? ['coding agents'] : []),
  ];
  if (unchanged.length) console.text(`Unchanged: ${unchanged.join(', ')}`, dim);
}
