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

// Records the telemetry events the CLI delivers, over loopback.

import type { StoredTelemetryEvent } from '@/core/state/state.ts';

const POLL_INTERVAL_MS = 50;
const DEFAULT_WAIT_MS = 15_000;

export type TelemetryRequest = {
  method: string;
  path: string;
  headers: Headers;
  event: StoredTelemetryEvent;
};

export class FakeTelemetryServer {
  readonly requests: TelemetryRequest[] = [];
  private readonly server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      this.requests.push({
        method: request.method,
        path: new URL(request.url).pathname,
        headers: request.headers,
        event: (await request.json()) as StoredTelemetryEvent,
      });
      return Response.json({});
    },
  });
  private readonly port = this.server.port;

  egress(): string {
    return `telemetry-loopback:${this.port}`;
  }

  /** The detached worker delivers after the CLI exits, so events arrive later than run() returns. */
  async waitForEvents(
    eventType: StoredTelemetryEvent['metadata']['event_type'],
    count = 1,
  ): Promise<TelemetryRequest[]> {
    const deadline = Date.now() + DEFAULT_WAIT_MS;
    for (;;) {
      const matching = this.requests.filter((r) => r.event.metadata.event_type === eventType);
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
}
