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

// Records the events the CLI sends to Sentry, over loopback.

import type { ErrorEvent } from '@sentry/bun';

export class FakeSentryServer {
  readonly events: ErrorEvent[] = [];
  readonly sessionStatuses: string[] = [];
  private readonly server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      this.record(await request.text());
      return Response.json({});
    },
  });

  egress(): string {
    return `sentry-loopback:${this.server.port}`;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }

  /** An envelope is a header line, then a header line and a payload line for each item. */
  private record(envelope: string): void {
    const [, ...items] = envelope.split('\n').filter(Boolean);
    for (let i = 0; i + 1 < items.length; i += 2) {
      const { type } = JSON.parse(items[i]) as { type: string };
      if (type === 'event') {
        this.events.push(JSON.parse(items[i + 1]) as ErrorEvent);
      } else if (type === 'session') {
        this.sessionStatuses.push((JSON.parse(items[i + 1]) as { status: string }).status);
      }
    }
  }
}
