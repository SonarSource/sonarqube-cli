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

// Serves a sonarqube-agent-plugins release bundle so Cursor plugin installation can be
// exercised without GitHub. Pass url() as SONARQUBE_CLI_AGENT_PLUGINS_BUNDLE_URL.

import { gzipSync } from 'node:zlib';

const BLOCK_SIZE = 512;
const USTAR = {
  name: { offset: 0, length: 100 },
  mode: { offset: 100, length: 8 },
  size: { offset: 124, length: 12 },
  checksum: { offset: 148, length: 8 },
  typeflag: { offset: 156, length: 1 },
  linkname: { offset: 157, length: 100 },
  magic: { offset: 257, length: 6 },
};
const TYPEFLAGS = { file: '0', directory: '5', symlink: '2' } as const;
const HTTP_NOT_FOUND = 404;

export interface BundleEntry {
  path: string;
  content?: string;
  type?: keyof typeof TYPEFLAGS;
  linkTarget?: string;
}

function header(entry: BundleEntry, size: number): Buffer {
  const buf = Buffer.alloc(BLOCK_SIZE);
  const write = (field: { offset: number; length: number }, value: string) =>
    buf.write(value, field.offset, field.length, 'utf-8');
  const octal = (value: number, field: { length: number }) =>
    `${value.toString(8).padStart(field.length - 1, '0')}\0`;
  write(USTAR.name, entry.path);
  write(USTAR.mode, octal(entry.type === 'directory' ? 0o755 : 0o644, USTAR.mode));
  write(USTAR.size, octal(size, USTAR.size));
  write(USTAR.typeflag, TYPEFLAGS[entry.type ?? 'file']);
  if (entry.linkTarget) write(USTAR.linkname, entry.linkTarget);
  write(USTAR.magic, 'ustar\0');
  write(USTAR.checksum, ' '.repeat(USTAR.checksum.length));
  let sum = 0;
  for (const byte of buf) sum += byte;
  write(USTAR.checksum, `${sum.toString(8).padStart(USTAR.checksum.length - 2, '0')}\0 `);
  return buf;
}

export function buildBundle(entries: BundleEntry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.type === 'file' || !entry.type ? (entry.content ?? '') : '');
    chunks.push(header(entry, data.length), data);
    const padding = (BLOCK_SIZE - (data.length % BLOCK_SIZE)) % BLOCK_SIZE;
    chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2));
  return gzipSync(Buffer.concat(chunks));
}

/** A minimal valid bundle: Cursor manifest, one skill, and optional extra entries. */
export function cursorPluginBundle(version: string, extra: BundleEntry[] = []): Buffer {
  return buildBundle([
    { path: '.cursor-plugin/', type: 'directory' },
    {
      path: '.cursor-plugin/plugin.json',
      content: JSON.stringify({ name: 'sonarqube', version }),
    },
    { path: 'skills/sonar-analyze/SKILL.md', content: `# Analyze ${version}\n` },
    ...extra,
  ]);
}

export class FakePluginBundleServer {
  private constructor(
    private readonly server: ReturnType<typeof Bun.serve>,
    private readonly state: { bundle: Buffer | undefined; requests: number },
  ) {}

  static start(bundle?: Buffer): FakePluginBundleServer {
    const state = { bundle, requests: 0 };
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        state.requests++;
        return state.bundle
          ? new Response(new Uint8Array(state.bundle), {
              headers: { 'content-type': 'application/gzip' },
            })
          : new Response('not found', { status: HTTP_NOT_FOUND });
      },
    });
    // The shared default server must not keep the test process alive.
    server.unref();
    return new FakePluginBundleServer(server, state);
  }

  url(): string {
    return `http://127.0.0.1:${this.server.port}/sonarqube-agent-plugins.tar.gz`;
  }

  serve(bundle: Buffer | undefined): void {
    this.state.bundle = bundle;
  }

  requestCount(): number {
    return this.state.requests;
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }
}
