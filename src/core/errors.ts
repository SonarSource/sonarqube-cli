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

/** An expected failure. Every error a command throws that is not one is reported to Sentry. */
export abstract class CliErrorBase extends Error {}

export class ApiCallError extends CliErrorBase {
  constructor(message: string) {
    super(message);
    this.name = 'ApiCallError';
  }
}

export class NetworkConfigError extends CliErrorBase {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NetworkConfigError';
  }
}

export class ProjectOrganizationError extends CliErrorBase {
  constructor(
    readonly projectKey: string,
    readonly expectedOrganization: string,
    readonly actualOrganization?: string,
  ) {
    super(
      actualOrganization
        ? `Project '${projectKey}' belongs to organization '${actualOrganization}', but the active organization is '${expectedOrganization}'.`
        : `Project '${projectKey}' could not be found or is not accessible.`,
    );
    this.name = 'ProjectOrganizationError';
  }
}

export class CryptographicError extends CliErrorBase {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CryptographicError';
  }
}
