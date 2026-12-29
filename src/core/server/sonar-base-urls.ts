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

const baseUrls = new Set<string>();

export function rememberSonarBaseUrl(baseUrl: string): void {
  baseUrls.add(baseUrl);
}

/** The path below the SonarQube base URL, or `undefined` when the request went to another service. */
export function sonarEndpointOf(requestUrl: string): string | undefined {
  const request = URL.parse(requestUrl);
  if (!request) return undefined;

  return [...baseUrls]
    .map((baseUrl) => endpointBelow(baseUrl, request))
    .filter((endpoint) => endpoint !== undefined)
    .sort((a, b) => a.length - b.length)[0];
}

function endpointBelow(baseUrl: string, request: URL): string | undefined {
  const base = URL.parse(baseUrl);
  if (base?.origin !== request.origin) return undefined;

  const basePath = base.pathname.replace(/\/$/, '');
  return request.pathname.startsWith(`${basePath}/`)
    ? request.pathname.slice(basePath.length)
    : undefined;
}
