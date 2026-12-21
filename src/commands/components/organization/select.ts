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

import {
  createFreeOrganization,
  offerFirstOrganization,
  OrganizationCreationUnavailableError,
  type OrganizationSetupProgress,
} from '@/commands/auth/organization.ts';
import { CommandFailedError } from '@/core/commands/command-error.ts';
import { toOrganizationSummary } from '@/core/domain/organization.ts';
import { discoverOrganizationFromConfig } from '@/core/project-discovery/project-info.ts';
import type { HttpClientError } from '@/core/server/errors.ts';
import {
  type Organization,
  type OrganizationMembership,
  type OrganizationsClient,
} from '@/core/server/organizations.ts';
import type { Paging } from '@/core/server/paging.ts';
import type { Console, SelectOption } from '@/core/ui/console.ts';

import { formatOrganizationRows, type OrganizationRow } from './rows.ts';

/**
 * Turn a rejected lookup into an error.
 *
 * A failed lookup gets its own message, so a network or server problem is never reported as
 * absent membership.
 */
export function organizationMembershipError(
  org: string,
  membership: Extract<OrganizationMembership, { status: 'not_member' | 'check_failed' }>,
): CommandFailedError {
  if (membership.status === 'not_member') {
    return new CommandFailedError(`You are not a member of organization '${org}'.`, {
      remediationHint: 'Choose an organization you belong to, then try again.',
    });
  }

  return new CommandFailedError(`Could not verify organization '${org}': ${membership.reason}`, {
    remediationHint: 'Check your network connection and the server status, then try again.',
  });
}

/** Fail unless the token belongs to the organization. */
export async function assertOrganizationMember(
  client: OrganizationsClient,
  org: string,
): Promise<void> {
  const membership = await client.checkMembership(org);
  if (membership.status !== 'member') {
    throw organizationMembershipError(org, membership);
  }
}

/**
 * Validate organization or get from list
 */
export async function validateOrSelectOrganization(
  client: OrganizationsClient,
  org: string | undefined,
  console: Console,
  activeOrgKey: string | undefined,
  progress?: OrganizationSetupProgress,
): Promise<string> {
  if (org) {
    await assertOrganizationMember(client, org);
    console.print(`Using organization: ${org}`);
    return org;
  }

  // Try to find organization in project configs first (skip the org listing)
  const discovered = await discoverOrganizationFromConfig(console);
  if (discovered) {
    const configOrg = discovered.value;
    const source = discovered.configFile ? `from ${discovered.configFile}` : 'from project config';
    const membership = await client.checkMembership(configOrg);
    if (membership.status === 'member') {
      console.print(`Using organization ${source}: ${configOrg}`);
      return configOrg;
    }
    // A stale key in a checked-in file cannot be corrected from here, so fall through to the
    // user's memberships rather than failing a command they can still complete. That lookup resolves
    // a single membership without asking anything, so it is worth trying on piped input too.
    if (membership.status === 'check_failed') {
      throw organizationMembershipError(configOrg, membership);
    }
    console.warn(`You are not a member of organization '${configOrg}' ${source}.`);
  }

  return await getUserSelectedOrganization(client, console, activeOrgKey, {
    allowCreation: true,
    progress,
  });
}

function organizationRequiredError(): CommandFailedError {
  return new CommandFailedError('Organization key is required.', {
    remediationHint:
      'Provide an organization key explicitly to the command (see --help for syntax), or enter one when prompted.',
  });
}

function cannotPromptForOrganizationError(): CommandFailedError {
  return new CommandFailedError('Cannot ask which organization to use without a terminal.', {
    remediationHint:
      "Run 'sonar list orgs' and provide an organization key explicitly to the command (see --help for syntax).",
  });
}

/**
 * How many keys the user may try before the prompt gives up.
 *
 * A prompt that never yields a usable answer would otherwise loop forever, which turns a stuck
 * terminal — or a test that runs out of queued answers — into a hang instead of an error.
 */
const MAX_ORGANIZATION_ATTEMPTS = 5;
const ORGANIZATION_SELECTION_CANCELLED = 'Organization selection cancelled';

/**
 * Prompt for an organization key until the token has membership.
 *
 * A typo — or an accidental Enter — is reported and asked again rather than failing the command.
 * Asking again cannot fix an outage, and piped input has nobody to ask, so those still abort on
 * the first rejection.
 */
async function promptForOrganizationKey(
  client: OrganizationsClient,
  console: Console,
): Promise<string> {
  let lastError = organizationRequiredError();

  for (let attempt = 0; attempt < MAX_ORGANIZATION_ATTEMPTS; attempt++) {
    const manualOrg = await console
      .textPromptResult('Enter organization key')
      .onCancellation(ORGANIZATION_SELECTION_CANCELLED)
      .orThrow();
    const org = manualOrg.trim();
    if (!org) {
      lastError = organizationRequiredError();
      if (!console.canPrompt()) {
        throw lastError;
      }
      console.warn(lastError.message);
      continue;
    }

    const membership = await client.checkMembership(org);
    if (membership.status === 'member') {
      return org;
    }
    lastError = organizationMembershipError(org, membership);
    if (membership.status !== 'not_member' || !console.canPrompt()) {
      throw lastError;
    }
    console.warn(lastError.message);
  }

  throw lastError;
}

function listMemberOrganizations(
  client: OrganizationsClient,
): Promise<{ organizations: Organization[]; paging: Paging }> {
  return client.listUserOrganizations().match(
    (result: { organizations: Organization[]; paging: Paging }) => result,
    (error: HttpClientError) => {
      throw new CommandFailedError(`Could not list your organizations: ${error.message}`, {
        remediationHint: 'Check your network connection and the server status, then try again.',
      });
    },
  );
}

function toSelectOption({ key, text }: OrganizationRow): SelectOption<string> {
  return { value: key, label: text };
}

const MANUAL_ENTRY = '__manual__';
const CREATE_NEW = '__create__';

export async function getUserSelectedOrganization(
  client: OrganizationsClient,
  console: Console,
  activeOrgKey: string | undefined,
  {
    allowCreation = false,
    progress,
  }: { allowCreation?: boolean; progress?: OrganizationSetupProgress } = {},
): Promise<string> {
  const {
    organizations: memberOrgs,
    paging: { total: orgTotal },
  } = await listMemberOrganizations(client);
  // Creation is only ever an explicit choice, so it needs someone to ask.
  const canCreate = allowCreation && console.canPrompt();
  // Deduce organization from API: if user is member of exactly one org, use it
  if (memberOrgs.length === 1 && orgTotal === 1) {
    const singleOrg = memberOrgs[0].key;
    console.print(`Using organization (only member): ${singleOrg}`);
    return singleOrg;
  }

  if (memberOrgs.length === 0) {
    if (canCreate) {
      return offerFirstOrganization(client, console, progress);
    }
    throw new CommandFailedError('You are not a member of any organization.', {
      remediationHint: 'Join a SonarQube Cloud organization, then try again.',
    });
  }

  // Multiple orgs available — let user pick from a list or enter manually
  if (orgTotal > memberOrgs.length) {
    console.print(
      `Showing first ${memberOrgs.length} of ${orgTotal} organizations. Use manual entry to select a different organization.`,
    );
  }
  const summaries = memberOrgs.map((org) => toOrganizationSummary(org, activeOrgKey));
  const orgOptions = [
    ...formatOrganizationRows(summaries).map(toSelectOption),
    { value: MANUAL_ENTRY, label: 'Enter organization key manually' },
  ];

  if (!console.canPrompt()) {
    throw cannotPromptForOrganizationError();
  }
  const choice = await selectOrganization(console, orgOptions, canCreate);
  if (choice === CREATE_NEW && canCreate) {
    return createOrganizationOrSelectExisting(client, console, orgOptions, progress);
  }
  return resolveChoice(client, console, choice);
}

async function createOrganizationOrSelectExisting(
  client: OrganizationsClient,
  console: Console,
  orgOptions: SelectOption<string>[],
  progress?: OrganizationSetupProgress,
): Promise<string> {
  try {
    return await createFreeOrganization(client, console, progress);
  } catch (error) {
    if (!(error instanceof OrganizationCreationUnavailableError)) {
      throw error;
    }
    progress?.record('create_org', 'failed');
    console.warn(`${error.message} Choose one of your organizations instead.`);
    return resolveChoice(client, console, await selectOrganization(console, orgOptions, false));
  }
}

async function selectOrganization(
  console: Console,
  orgOptions: SelectOption<string>[],
  offerCreation: boolean,
): Promise<string> {
  const options = offerCreation
    ? [...orgOptions, { value: CREATE_NEW, label: 'Create a new organization' }]
    : orgOptions;
  return console
    .selectPromptResult<string>('Select an organization', options)
    .onCancellation(ORGANIZATION_SELECTION_CANCELLED)
    .orThrow();
}

function resolveChoice(
  client: OrganizationsClient,
  console: Console,
  choice: string,
): Promise<string> | string {
  return choice === MANUAL_ENTRY ? promptForOrganizationKey(client, console) : choice;
}
