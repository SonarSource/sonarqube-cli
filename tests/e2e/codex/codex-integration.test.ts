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
const readCommand = IS_WINDOWS ? 'Get-Content -LiteralPath fixture.txt' : 'cat fixture.txt';

// By default only the model is scripted. Codex generates the hook payloads and applies the decisions.
function responsesServer(requests: string[], apiKey?: string) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 120,
    async fetch(request) {
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/responses') {
        return new Response(null, { status: 404 });
      }
      const body = await request.text();
      const { input, tools } = JSON.parse(body) as {
        input: { type: string }[];
        tools: { name?: string }[];
      };
      requests.push(JSON.stringify(input));
      if (apiKey) {
        // Keep the Harbor key outside the agent and never forward an unmasked fixture.
        if (body.includes(TOKEN)) return new Response(null, { status: 400 });
        return fetchAuthenticated('https://api.portkey.ai/v1/responses', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-portkey-api-key': apiKey },
          body,
          signal: AbortSignal.timeout(90000),
        });
      }
      const result = input.some((item) => item.type === 'function_call_output');
      const useExec = tools.some((tool) => tool.name === 'exec_command');
      const item = result
        ? {
            type: 'message',
            id: 'msg_1',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Done' }],
          }
        : {
            type: 'function_call',
            name: useExec ? 'exec_command' : 'shell_command',
            call_id: 'call_1',
            id: 'fc_1',
            arguments: JSON.stringify(
              useExec ? { cmd: readCommand, login: false } : { command: readCommand, login: false },
            ),
          };
      const response = { id: result ? 'resp_2' : 'resp_1', object: 'response' };
      const events = [
        { type: 'response.created', response },
        { type: 'response.output_item.done', item },
        {
          type: 'response.completed',
          response: { ...response, status: 'completed', output: [item] },
        },
      ];
      return new Response(
        events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    },
  });
}

// Resolve before the harness adds its agent stubs to PATH.
const codex = Bun.which('codex');
describe.skipIf(!codex && !portkeyKey)('sonar integrate codex with real Codex', () => {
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

  async function run(prompt: string, apiKey?: string) {
    if (!codex) throw new Error('Codex is required');
    const requests: string[] = [];
    const server = responsesServer(requests, apiKey);
    try {
      const child = Bun.spawn(
        [
          codex,
          'exec',
          '--skip-git-repo-check',
          '--dangerously-bypass-hook-trust',
          '--sandbox',
          'read-only',
          '-m',
          apiKey ? 'gpt-6.1-terra' : 'gpt-5.4',
          '-c',
          'model_provider="fixture"',
          '-c',
          'model_providers.fixture={name="Fixture",wire_api="responses",base_url="http://127.0.0.1:' +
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
          timeout: apiKey ? 150000 : 30000,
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

  it('lets a clean prompt and file through', async () => {
    harness.cwd.writeFile('fixture.txt', 'clean-file-marker');
    const result = await run('Read fixture.txt');
    expect(result.out).toContain('Done');
    expect(result.requests[0]).toContain('Read fixture.txt');
    expect(result.requests[1]).toContain('clean-file-marker');
    expect(result.requests[1]).not.toContain('Secrets were redacted');
  }, 40000);

  it('sends only masked tool output to the model', async () => {
    harness.cwd.writeFile('fixture.txt', 'before ' + TOKEN + ' after\n');
    const result = await run('Read fixture.txt');
    expect(result.out).toContain('Done');
    expect(result.requests[1]).toMatch(/before ghp\*+ after/);
    expect(result.requests[1]).toContain('[SonarQube] Secrets were redacted');
    expect(result.requests.join('')).not.toContain(TOKEN);
  }, 40000);

  it.skipIf(!portkeyKey)(
    'redacts file secrets in a live Portkey-backed Codex turn',
    async () => {
      const marker = crypto.randomUUID();
      harness.cwd.writeFile('fixture.txt', marker + ' ' + TOKEN + '\n');
      const result = await run(
        'Run `' + readCommand + '` once. Reply with only the first word of the file, then stop.',
        portkeyKey,
      );
      expect(result.out).toContain(marker);
      const inputs = result.requests.join('');
      expect(inputs).toContain('[SonarQube] Secrets were redacted');
      expect(inputs).not.toContain(TOKEN);
    },
    160000,
  );
});
