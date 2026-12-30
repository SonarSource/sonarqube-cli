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

import { fetchAuthenticated } from '@/core/server/fetch';

interface ModelProxyOptions {
  path: string;
  upstreamUrl: string;
  upstreamHeaders: (request: Request) => Record<string, string>;
  isAllowed?: (body: string) => boolean;
}

/** Forwards an agent's model requests. `delivered` holds only the bodies the live model accepted. */
export function startModelProxy(options: ModelProxyOptions) {
  const requests: string[] = [];
  const delivered: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 120,
    async fetch(request) {
      if (request.method !== 'POST' || new URL(request.url).pathname !== options.path) {
        return new Response(null, { status: 404 });
      }
      const body = await request.text();
      requests.push(body);
      if (options.isAllowed?.(body) === false) return new Response(null, { status: 400 });
      const upstream = await fetchAuthenticated(options.upstreamUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...options.upstreamHeaders(request) },
        body,
        signal: AbortSignal.timeout(90000),
      });
      if (upstream.ok) delivered.push(body);
      // Bun decodes the body. Let the server set the downstream framing.
      const headers = new Headers();
      const contentType = upstream.headers.get('content-type');
      if (contentType) headers.set('content-type', contentType);
      return new Response(upstream.body, { status: upstream.status, headers });
    },
  });
  return {
    requests,
    delivered,
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}
