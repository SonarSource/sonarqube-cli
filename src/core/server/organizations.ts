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

// SonarQube Organizations API wrapper (SonarQube Cloud — Server has no organizations).

import logger from '../observability/logger.ts';
import { errAsync, okAsync, type ResultAsync } from '../result.ts';
import { type HttpClientError, isCriticalFailure } from './errors.ts';
import type { SonarHttpClient } from './http-client.ts';
import { hasNextPage, type Paging } from './paging.ts';

const MAX_ORGANIZATIONS_PER_PAGE = 500;

export interface Organization {
  key: string;
  name: string;
  alm?: { key: string; url?: string };
  actions?: { admin: boolean };
  onlyPrivateProjects?: { enabled: boolean };
}

export interface OrganizationBinding {
  devOpsPlatform: string;
  devOpsPlatformUrl?: string;
}

/** The two server-side identifiers `/organizations/organizations` returns for an organization. */
export interface OrganizationRecord {
  id: string;
  uuidV4: string;
}

/** One price point of a billing plan; only the amounts matter for picking the zero-cost plan. */
export interface BillingPlan {
  name: string;
  tiers: { priceId: string; currencyOptions: { unitAmount: number }[] }[];
}

export interface BillingSubscription {
  planKey: string;
  status?: string;
}

/** Result of checking whether the current token has membership in an organization. */
export type OrganizationMembership =
  { status: 'member' } | { status: 'not_member' } | { status: 'check_failed'; reason: string };

export class OrganizationsClient {
  private readonly client: SonarHttpClient;
  private readonly orgInfoCache = new Map<
    string,
    ResultAsync<OrganizationRecord | null, HttpClientError>
  >();

  constructor(client: SonarHttpClient) {
    this.client = client;
  }

  /** The connection URL this client talks to, for links shown to the user. */
  get baseUrl(): string {
    return this.client.baseUrl;
  }

  /**
   * Get an organization by key and return its server-side UUID (uuidV4).
   * Uses the region-specific Cloud API host (SonarQube Cloud only).
   */
  getOrganizationId(organizationKey: string): ResultAsync<string | null, HttpClientError> {
    return this.organizationRecordOrNull(organizationKey).map((info) => info?.uuidV4 ?? null);
  }

  /**
   * Get an organization by key and return its legacy alphanumeric ID (not the
   * uuidV4). Some APIs, like dop-translation, key off this legacy ID rather
   * than the uuidV4 (SonarQube Cloud only).
   */
  getOrganizationLegacyId(organizationKey: string): ResultAsync<string | null, HttpClientError> {
    return this.organizationRecordOrNull(organizationKey).map((info) => info?.id ?? null);
  }

  /**
   * Both identifiers in one cached lookup. `null` means the server resolved no organization;
   * a failed lookup stays an `Err`. The two getters above collapse that distinction, so a
   * caller that needs it comes here.
   */
  getOrganizationRecord(
    organizationKey: string,
  ): ResultAsync<OrganizationRecord | null, HttpClientError> {
    let pending = this.orgInfoCache.get(organizationKey);
    if (!pending) {
      pending = this.fetchOrganizationRecord(organizationKey);
      this.orgInfoCache.set(organizationKey, pending);
    }
    return pending;
  }

  /**
   * The organization's uuidV4 straight from the server, bypassing the cache. A freshly created
   * organization is not visible to Cloud at once, and a cached `null` would hide it once it is.
   */
  getUncachedOrganizationId(organizationKey: string): ResultAsync<string | null, HttpClientError> {
    return this.fetchOrganizationRecord(organizationKey).map((info) => info?.uuidV4 ?? null);
  }

  /**
   * Create an organization (`POST /api/organizations/create`, SonarQube Cloud only). A taken key
   * resolves to `UnexpectedApiError` with status 409; a caller without permission gets 403.
   */
  createOrganization(
    key: string,
    name: string,
  ): ResultAsync<{ organization: { key: string; name: string } }, HttpClientError> {
    return this.client.postFormJson<{ organization: { key: string; name: string } }>(
      '/api/organizations/create',
      { key, name },
    );
  }

  /** `GET /billing/plans`: every plan Cloud offers. */
  listBillingPlans(): ResultAsync<BillingPlan[], HttpClientError> {
    return this.client.get<BillingPlan[]>('/billing/plans', { product: 'SonarCloud' });
  }

  /** `GET /billing/subscriptions` for an organization's uuidV4. */
  listSubscriptions(organizationUuid: string): ResultAsync<BillingSubscription[], HttpClientError> {
    return this.client
      .get<{ subscriptions: BillingSubscription[] }>('/billing/subscriptions', {
        resourceId: organizationUuid,
        resourceType: 'organization',
      })
      .map((result) => result.subscriptions);
  }

  /** The billing contact for a new subscription; `''` when the account has no email. */
  getCurrentUserEmail(): ResultAsync<string, HttpClientError> {
    return this.client
      .get<{ email?: string }>('/api/users/current')
      .map((result) => result.email ?? '');
  }

  /**
   * `POST /billing/subscriptions`: subscribe an organization to the plan priced `priceId`.
   * The endpoint rejects a null `email`, so callers pass `''` when the account has none.
   */
  createSubscription(
    organizationUuid: string,
    organizationName: string,
    priceId: string,
    email: string,
  ): ResultAsync<unknown, HttpClientError> {
    return this.client.post('/billing/subscriptions', {
      customerName: organizationName,
      entityId: organizationUuid,
      entityType: 'organization',
      email,
      priceId,
    });
  }

  /**
   * For the single-id getters: an unresolvable key and a refused one are both dead ends to
   * their callers. A critical failure still propagates, so an outage stays retryable.
   */
  private organizationRecordOrNull(
    organizationKey: string,
  ): ResultAsync<OrganizationRecord | null, HttpClientError> {
    return this.getOrganizationRecord(organizationKey).orElse((error) =>
      isCriticalFailure(error) ? errAsync(error) : okAsync(null),
    );
  }

  private fetchOrganizationRecord(
    organizationKey: string,
  ): ResultAsync<OrganizationRecord | null, HttpClientError> {
    const endpoint = '/organizations/organizations';
    // Logging inside the cached chain: one failed lookup logs once, however many getters read it.
    return this.client
      .get<OrganizationRecord[]>(endpoint, { organizationKey, excludeEligibility: 'true' })
      .map((result) => result[0] ?? null)
      .mapErr((error) => {
        logger.debug(
          `Organization lookup for '${organizationKey}' failed: ${error.name}: ${error.message}`,
        );
        return error;
      });
  }

  /**
   * List the organizations the caller is a member of.
   *
   * Errors are not swallowed here. An empty list sends the login flow to the manual
   * organization prompt, so a failed request must not look like an empty list.
   */
  listUserOrganizations(
    page = 1,
    ps = 10,
  ): ResultAsync<{ organizations: Organization[]; paging: Paging }, HttpClientError> {
    return this.client.get<{ organizations: Organization[]; paging: Paging }>(
      '/api/organizations/search',
      { member: true, ps, p: page },
    );
  }

  /**
   * Check whether the current token resolves membership for an organization.
   *
   * The configured organization can be public without being a token membership. Only the
   * member-filtered endpoint makes that distinction, so errors must remain distinct from an
   * absent membership.
   */
  async checkMembership(organizationKey: string): Promise<OrganizationMembership> {
    for (let page = 1; ; page += 1) {
      const result = await this.listUserOrganizations(page, MAX_ORGANIZATIONS_PER_PAGE);
      if (result.isErr()) return { status: 'check_failed', reason: result.error.message };

      const { organizations, paging } = result.value;
      if (organizations.some((organization) => organization.key === organizationKey)) {
        return { status: 'member' };
      }
      if (organizations.length === 0 || !hasNextPage(paging)) {
        return { status: 'not_member' };
      }
    }
  }

  /**
   * Fetch a single organization's full record by key via `/api/organizations/search`'s
   * `organizations` filter param, without listing every org the user is a member of.
   * Used by the `sonar import --org` fast path to resolve `alm.key` and
   * `onlyPrivateProjects.enabled` up front instead of leaving them unresolved.
   *
   * Unlike most lookups in this class, network/API failures are NOT swallowed here: callers
   * rely on `onlyPrivateProjects.enabled` for visibility enforcement, and silently returning
   * `undefined` on a transient failure would silently disable that enforcement instead of
   * surfacing the problem. A `undefined` return only ever means "no org with this key".
   */
  fetchOrganizationByKey(
    organizationKey: string,
  ): ResultAsync<Organization | undefined, HttpClientError> {
    return this.client
      .get<{ organizations: Organization[] }>('/api/organizations/search', {
        organizations: organizationKey,
      })
      .map((result) => result.organizations.find((org) => org.key === organizationKey));
  }

  /**
   * ALM-type lookup via `GET /dop-translation/organization-bindings` (SonarQube Cloud only,
   * region-specific API host), keyed by the org's **legacy** id (not `uuidV4`). Used to format
   * `provision_projects`' `installationKeys` param correctly for the org's connected DevOps
   * platform. Lookup failures are reported to the caller rather than swallowed, so callers can
   * tell them apart from an org that genuinely has no binding.
   */
  getOrganizationAlmKey(organizationKey: string): ResultAsync<string | undefined, HttpClientError> {
    return this.getOrganizationBinding(organizationKey).map((binding) => binding?.devOpsPlatform);
  }

  /** The linked DevOps platform and its URL from Cloud's organization binding metadata. */
  getOrganizationBinding(
    organizationKey: string,
  ): ResultAsync<OrganizationBinding | undefined, HttpClientError> {
    return this.getOrganizationLegacyId(organizationKey).andThen((organizationId) => {
      if (!organizationId) return okAsync(undefined);

      return this.client
        .get<{ organizationBindings: OrganizationBinding[] }>(
          '/dop-translation/organization-bindings',
          { organizationId },
        )
        .map((result) => result.organizationBindings[0]);
    });
  }

  /**
   * Check whether an organization is entitled to a specific billing feature via
   * `GET /billing/entitlements` (SonarQube Cloud only, region-specific API host).
   */
  checkBillingEntitlement(
    organizationUuid: string,
    entitlement: string,
  ): ResultAsync<boolean, HttpClientError> {
    const endpoint = '/billing/entitlements';
    return this.client
      .get<{ entitlements: Array<{ allowedFeatures: string[] }> }>(endpoint, {
        resourceId: organizationUuid,
        resourceType: 'organization',
      })
      .map((result) => result.entitlements.some((e) => e.allowedFeatures.includes(entitlement)))
      .orElse((error) => {
        if (isCriticalFailure(error)) return errAsync(error);
        logger.debug(
          `Failed to check '${entitlement}' billing entitlement: ${error.name}: ${error.message}`,
        );
        return okAsync(false);
      });
  }

  hasPrivateProjectsEntitlement(organizationKey: string): ResultAsync<boolean, HttpClientError> {
    return this.getOrganizationId(organizationKey).andThen((uuid) => {
      if (!uuid) return okAsync(false);
      return this.checkBillingEntitlement(uuid, 'privateProjects');
    });
  }
}
