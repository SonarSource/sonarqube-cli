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

// Records the telemetry and Sentry events the CLI sends, over loopback.

import type { ErrorEvent } from '@sentry/bun';

import type { StoredTelemetryEvent } from '@/core/state/state.ts';

const POLL_INTERVAL_MS = 50;
const TELEMETRY_WAIT_MS = 15_000;

export type TelemetryRequest = {
  method: string;
  headers: Headers;
  event: StoredTelemetryEvent;
};

export class FakeObservabilityServer {
  readonly telemetryRequests: TelemetryRequest[] = [];
  readonly sentryEvents: ErrorEvent[] = [];
  readonly sentrySessionStatuses: string[] = [];
  private readonly server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === '/cli') {
        const event = (await request.json()) as StoredTelemetryEvent;
        this.telemetryRequests.push({ method: request.method, headers: request.headers, event });
      } else if (pathname === '/api/1/envelope/') {
        this.recordEnvelope(await request.text());
      } else {
        return new Response('Not Found', { status: 404 });
      }
      return Response.json({});
    },
  });
  private readonly port = this.server.port;

  egress(): string {
    return `loopback:${this.port}`;
  }

  /** The detached worker delivers after the CLI exits, so events arrive later than run() returns. */
  async waitForTelemetry(
    eventType: StoredTelemetryEvent['metadata']['event_type'],
    count = 1,
  ): Promise<TelemetryRequest[]> {
    const deadline = Date.now() + TELEMETRY_WAIT_MS;
    for (;;) {
      const matching = this.telemetryRequests.filter(
        ({ event }) => event.metadata.event_type === eventType,
      );
      if (matching.length >= count) return matching;
      if (Date.now() > deadline) {
        throw new Error(`Received ${matching.length} of ${count} ${eventType} events in time.`);
      }
      await Bun.sleep(POLL_INTERVAL_MS);
    }
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  /** An envelope is a header line, then a header line and a payload line for each item. */
  private recordEnvelope(envelope: string): void {
    const [, ...items] = envelope.split('\n').filter(Boolean);
    for (let i = 0; i + 1 < items.length; i += 2) {
      const { type } = JSON.parse(items[i]) as { type: string };
      if (type === 'event') {
        this.sentryEvents.push(JSON.parse(items[i + 1]) as ErrorEvent);
      } else if (type === 'session') {
        const { status } = JSON.parse(items[i + 1]) as { status: string };
        this.sentrySessionStatuses.push(status);
      }
    }
  }
}
