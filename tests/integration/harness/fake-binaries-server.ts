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

// Lightweight in-process fake binaries server (Bun.serve).
// Simulates binaries.sonarsource.com so scanner installation can be exercised
// without real network calls. Serves versioned
// artifacts from tests/integration/resources/dependency-artifacts/ — downloaded
// by setup-integration-resources.ts — and returns 404 for unknown paths.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CONTAINER_SCANNER_BINARY_NAME,
  CONTEXT_AUGMENTATION_BINARY_NAME,
  SCA_SCANNER_BINARY_NAME,
  SECRETS_BINARY_NAME,
} from '@/core/host/install/install-types.ts';

import { DEPENDENCY_ARTIFACTS_DIR } from '../../../build-scripts/dependency-artifacts-path.js';
import type { RecordedRequest } from './types.js';

const ARTIFACT_FILENAME_PATTERN = new RegExp(
  String.raw`^((${SECRETS_BINARY_NAME}|${SCA_SCANNER_BINARY_NAME}|${CONTAINER_SCANNER_BINARY_NAME})-.*\.(exe|bin)|` +
    String.raw`${CONTEXT_AUGMENTATION_BINARY_NAME}-.*\.tar\.gz)(\.asc)?$`,
);

const TRUNCATED_BODY_BYTES = 1024;
const TRUNCATED_BODY_DELAY_MS = 100;

function pickContentType(filename: string): string {
  if (filename.endsWith('.asc')) return 'text/plain';
  if (filename.endsWith('.tar.gz')) return 'application/gzip';
  return 'application/octet-stream';
}

export class FakeBinariesServer {
  private readonly server: ReturnType<typeof Bun.serve>;
  private readonly requests: RecordedRequest[];
  private readonly state: { stableVersion?: string };

  constructor(
    server: ReturnType<typeof Bun.serve>,
    requests: RecordedRequest[],
    state: { stableVersion?: string },
  ) {
    this.server = server;
    this.requests = requests;
    this.state = state;
  }

  /** Base URL to pass as SONARQUBE_CLI_BINARIES_URL. */
  baseUrl(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  getRecordedRequests(): RecordedRequest[] {
    return [...this.requests];
  }

  setStableVersion(version: string): void {
    this.state.stableVersion = version;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }
}

export class FakeBinariesServerBuilder {
  private _loadArtifacts = true;
  private _stableVersion?: string;
  private _truncatedBodies = false;

  /**
   * Makes the server return 404 for every request, simulating artifacts being
   * unavailable (e.g. unknown version, server outage).
   */
  noArtifacts(): this {
    this._loadArtifacts = false;
    return this;
  }

  withStableVersion(version: string): this {
    this._stableVersion = version;
    return this;
  }

  truncatedBodies(): this {
    this._truncatedBodies = true;
    return this;
  }

  start(): Promise<FakeBinariesServer> {
    const truncatedBodies = this._truncatedBodies;
    const requests: RecordedRequest[] = [];
    const state = { stableVersion: this._stableVersion };

    // Load versioned artifacts from resources (sonar-secrets and sca-scanner-cli .exe[.asc],
    // sonar-context-augmentation .tar.gz[.asc]).
    const files = new Map<string, Buffer>();
    if (this._loadArtifacts) {
      for (const name of readdirSync(DEPENDENCY_ARTIFACTS_DIR)) {
        if (ARTIFACT_FILENAME_PATTERN.test(name)) {
          files.set(name, readFileSync(join(DEPENDENCY_ARTIFACTS_DIR, name)));
        }
      }
    }

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const url = new URL(req.url);
        const path = url.pathname;
        const query: Record<string, string> = {};
        url.searchParams.forEach((v, k) => {
          query[k] = v;
        });
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k] = v;
        });

        requests.push({
          method: req.method,
          url: req.url,
          path,
          query,
          headers,
          timestamp: Date.now(),
        });

        if (path === '/Distribution/sonarqube-cli/stable.version' && state.stableVersion) {
          return new Response(state.stableVersion, {
            headers: { 'Content-Type': 'text/plain' },
          });
        }

        // Match the requested filename against known artifacts
        const filename = path.split('/').at(-1) ?? '';
        const fileBytes = files.get(filename);
        if (!fileBytes) {
          return new Response('Not Found', { status: 404 });
        }

        const contentType = pickContentType(filename);
        if (truncatedBodies) {
          const partial = fileBytes.subarray(0, TRUNCATED_BODY_BYTES);
          const body = new ReadableStream({
            start(controller) {
              controller.enqueue(partial);
            },
            async pull(controller) {
              await Bun.sleep(TRUNCATED_BODY_DELAY_MS);
              controller.error(new Error('connection cut'));
            },
          });
          return new Response(body, {
            headers: { 'Content-Type': contentType, 'Content-Length': String(fileBytes.length) },
          });
        }
        return new Response(fileBytes, { headers: { 'Content-Type': contentType } });
      },
    });

    return Promise.resolve(new FakeBinariesServer(server, requests, state));
  }
}
