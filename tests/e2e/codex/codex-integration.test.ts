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

import { IS_WINDOWS, TestHarness } from '../../integration/harness';
import { startModelProxy } from '../_common/model-proxy';
import {
  CODE_WITH_ISSUE,
  EDITED_FILE,
  EXPECTED_FINDING,
  integrateWithVortex,
  vortexStaging,
} from '../_common/vortex-edit';

// Synthetic GitHub token shared with the Claude Code scenarios.
// sonar-ignore-next-line S6769
const TOKEN = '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';

const portkeyKey = process.env.HB_CODEX_API_KEY;
// Keep the Harbor key outside Codex and inspect what reaches the live model.
function portkeyProxy() {
  return startModelProxy({
    path: '/v1/responses',
    upstreamUrl: 'https://api.portkey.ai/v1/responses',
    upstreamHeaders: () => ({ 'x-portkey-api-key': portkeyKey ?? '' }),
    isAllowed: (body) => Boolean(portkeyKey) && !body.includes(TOKEN),
  });
}

// Resolve before the harness adds its agent stubs to PATH.
const codex = Bun.which('codex');

async function runCodex(
  harness: TestHarness,
  prompt: string,
  args: string[],
  extraEnv: Record<string, string> = {},
) {
  if (!codex) throw new Error('Codex is required');
  const proxy = portkeyProxy();
  try {
    const child = Bun.spawn(
      [
        codex,
        'exec',
        '--skip-git-repo-check',
        '--dangerously-bypass-hook-trust',
        ...args,
        '-c',
        'model_provider="portkey"',
        '-c',
        `model_providers.portkey={name="Portkey",wire_api="responses",base_url="${proxy.url}/v1"}`,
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
            ...extraEnv,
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

    return { out, err, requests: proxy.requests, delivered: proxy.delivered };
  } finally {
    await proxy.stop();
  }
}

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

  function run(prompt: string) {
    const fixtureArgs = [
      join(import.meta.dir, 'read-fixture.ts'),
      join(harness.cwd.path, 'fixture.txt'),
    ];
    return runCodex(harness, prompt, [
      '--sandbox',
      'read-only',
      '-c',
      `mcp_servers.fixture={command=${JSON.stringify(process.execPath)},args=${JSON.stringify(fixtureArgs)},required=true}`,
    ]);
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
      'Call the read_fixture MCP tool once. Do not use the shell. Return the complete tool output verbatim, including any notices, then stop.',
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

describe.skipIf(!codex || !portkeyKey || !vortexStaging.hasCredentials)(
  'Vortex analysis of a real Codex edit',
  () => {
    let harness: TestHarness;
    beforeEach(async () => {
      harness = await TestHarness.create();
      await integrateWithVortex(harness, 'codex');
    }, 100000);

    afterEach(async () => {
      await harness.dispose();
    });

    it('delivers the finding for an apply_patch edit to the model', async () => {
      const { err, delivered } = await runCodex(
        harness,
        `Use apply_patch exactly once to add the file ${EDITED_FILE} with exactly this content, then stop. ` +
          `The unreachable code is intentional, so do not fix it.\n\n${CODE_WITH_ISSUE}`,
        [
          '--sandbox',
          'workspace-write',
          '-c',
          'approval_policy="never"',
          // Without a sandbox mode, Codex on Windows treats the workspace as read-only.
          ...(IS_WINDOWS ? ['-c', 'windows.sandbox="unelevated"'] : []),
          '--disable',
          'shell_tool',
        ],
        vortexStaging.cliEnv,
      );

      expect(harness.cwd.exists(EDITED_FILE), err).toBe(true);
      expect(delivered.join('\n'), err).toMatch(EXPECTED_FINDING);
    }, 160000);
  },
);
