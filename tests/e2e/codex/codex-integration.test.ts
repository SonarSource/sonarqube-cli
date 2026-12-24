/*
 * SonarQube CLI
 * Copyright (C) 2026 SonarSource Sàrl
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
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { fetchAuthenticated } from '@/core/server/fetch';

import { IS_WINDOWS, TestHarness } from '../../integration/harness';

// Synthetic GitHub token shared with the Claude Code scenarios.
// sonar-ignore-next-line S6769
const TOKEN = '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';

const portkeyKey = process.env.HB_CODEX_API_KEY;
// Keep the Harbor key outside Codex and inspect what reaches the live model.
function portkeyProxy(requests: string[]) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 120,
    async fetch(request) {
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/responses') {
        return new Response(null, { status: 404 });
      }
      const body = await request.text();
      requests.push(body);
      if (!portkeyKey || body.includes(TOKEN)) return new Response(null, { status: 400 });
      const upstream = await fetchAuthenticated('https://api.portkey.ai/v1/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-portkey-api-key': portkeyKey },
        body,
        signal: AbortSignal.timeout(90000),
      });
      // Bun decodes the body. Let the server set the downstream framing.
      const headers = new Headers();
      const contentType = upstream.headers.get('content-type');
      if (contentType) headers.set('content-type', contentType);
      return new Response(upstream.body, { status: upstream.status, headers });
    },
  });
}

// Resolve before the harness adds its agent stubs to PATH.
const codex = Bun.which('codex');
describe.skipIf(!codex)('sonar integrate codex with real Codex', () => {
  let harness: TestHarness;
  beforeEach(async () => {
    harness = await TestHarness.create();
    const server = await harness.newFakeServer().withAuthToken('tok').start();
    harness.withAuth(server.baseUrl(), 'tok');
    await harness.withCliInPath().newFakeBinariesServer().start();
    const install = await harness.run('integrate codex --non-interactive', { timeoutMs: 90000 });
    expect(install.exitCode, install.stderr).toBe(0);
    const config = harness.userHome.file('.codex', 'hooks.json').asText();
    expect(config).toContain('UserPromptSubmit');
    expect(config).toContain('PostToolUse');
  }, 100000);

  afterEach(async () => {
    await harness.dispose();
  });

  async function run(prompt: string) {
    if (!codex) throw new Error('Codex is required');
    const fixtureArgs = [
      join(import.meta.dir, 'read-fixture.ts'),
      join(harness.cwd.path, 'fixture.txt'),
    ];
    const requests: string[] = [];
    const server = portkeyProxy(requests);
    try {
      const child = Bun.spawn(
        [
          codex,
          'exec',
          '--skip-git-repo-check',
          '--dangerously-bypass-hook-trust',
          '--sandbox',
          'read-only',
          '-c',
          `mcp_servers.fixture={command=${JSON.stringify(process.execPath)},args=${JSON.stringify(fixtureArgs)},required=true}`,
          '-m',
          'gpt-6.1-terra',
          '-c',
          'model_provider="portkey"',
          '-c',
          'model_providers.portkey={name="Portkey",wire_api="responses",base_url="http://127.0.0.1:' +
            server.port +
            '/v1"}',
          prompt,
        ],
        {
          cwd: harness.cwd.path,
          env: harness.env({
            extraEnv: {
              ...(IS_WINDOWS
                ? {
                    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
                    TEMP: harness.userHome.path,
                    TMP: harness.userHome.path,
                  }
                : {}),
              CODEX_HOME: join(harness.userHome.path, '.codex'),
            },
          }),
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 150000,
        },
      );
      const [code, out, err] = await Promise.all([
        child.exited,
        child.stdout.text(),
        child.stderr.text(),
      ]);
      expect(code, err).toBe(0);

      return { out, err, requests };
    } finally {
      await server.stop(true);
    }
  }

  it('blocks secret prompts before any model request', async () => {
    const result = await run('Use my token ' + TOKEN);
    expect(result.err).toContain('UserPromptSubmit Blocked');
    expect(result.requests).toHaveLength(0);
  }, 40000);

  async function readFileWithCodex(contents: string) {
    const marker = crypto.randomUUID();
    harness.cwd.writeFile('fixture.txt', marker + ' ' + contents + '\n');
    const result = await run(
      'Call the read_fixture MCP tool once. Do not use the shell. Reply with the first word of the file, then stop.',
    );
    expect(result.out, result.err).toContain(marker);
    return result.requests.join('\n');
  }

  it.skipIf(!portkeyKey)(
    'lets a clean prompt and file through',
    async () => {
      const inputs = await readFileWithCodex('clean-file-marker');
      expect(inputs).toContain('clean-file-marker');
      expect(inputs).not.toContain('[SonarQube] Secrets were redacted');
    },
    160000,
  );

  it.skipIf(!portkeyKey)(
    'sends only masked tool output to the model',
    async () => {
      const inputs = await readFileWithCodex('before ' + TOKEN + ' after');
      expect(inputs).toMatch(/before ghp\*+ after/);
      expect(inputs).toContain('[SonarQube] Secrets were redacted');
      expect(inputs).not.toContain(TOKEN);
    },
    160000,
  );
});
