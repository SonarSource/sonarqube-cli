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

import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';
import { runPiExtension } from '../../harness/pi-extension-host';
import { IS_WINDOWS } from '../../harness/platform';
import { installRecordingStub, type StubResponse } from '../../harness/recording-stub';

const FAKE_TOKEN = 'fake-token';
const EXTENSION_PATH = ['.pi', 'agent', 'extensions', 'sonar-secrets.ts'];
const BLOCKED_PREFIX = '[SonarQube] Message blocked: could not verify this message for secrets';

function userMessage(text: string) {
  return {
    event: 'message_end',
    payload: { type: 'message_end', message: { role: 'user', content: text } },
  };
}

function contentOf(result: unknown): string {
  return (result as { message: { content: string } }).message.content;
}

describe('integrate pi: secrets extension, run against the real CLI', () => {
  let harness: TestHarness;
  let extensionPath: string;

  async function installExtension(): Promise<void> {
    harness.state().withSecretsBinaryInstalled();
    harness.withCliInPath();
    const server = await harness
      .newFakeServer()
      .withAuthToken(FAKE_TOKEN)
      .withProject('proj')
      .start();
    harness.withAuth(server.baseUrl(), FAKE_TOKEN);
    harness.cwd.writeFile(
      'sonar-project.properties',
      [`sonar.host.url=${server.baseUrl()}`, 'sonar.projectKey=proj'].join('\n'),
    );
    const install = await harness.run('integrate pi --non-interactive');
    expect(install.exitCode).toBe(0);
    extensionPath = harness.userHome.file(...EXTENSION_PATH).path;
  }

  function installFakeSonar(response: StubResponse): string {
    const fakeDir = join(harness.userHome.path, 'fake-sonar-bin');
    installRecordingStub(join(fakeDir, 'sonar'), {
      invocationsFile: join(fakeDir, 'invocations.jsonl'),
      fallback: response,
    });
    return `${fakeDir}:${process.env.PATH ?? ''}`;
  }

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it.skipIf(IS_WINDOWS)(
    'does not crash on a very large prompt when sonar stops without reading it',
    async () => {
      await installExtension();

      const run = await runPiExtension(
        harness,
        extensionPath,
        [userMessage('x'.repeat(5_000_000))],
        { env: { PATH: installFakeSonar({ exitCode: 1 }) } },
      );

      expect(contentOf(run.results[0])).toStartWith(BLOCKED_PREFIX);
      expect(run.stderr).not.toContain('EPIPE');
    },
    { timeout: 60000 },
  );

  it.skipIf(IS_WINDOWS)(
    'still masks a very large prompt, whose masked text is more than 1 MB',
    async () => {
      await installExtension();
      const bigMaskedAnswer = JSON.stringify({ block: false, redactedText: 'x'.repeat(2_000_000) });

      const run = await runPiExtension(harness, extensionPath, [userMessage('a long log')], {
        env: { PATH: installFakeSonar({ stdout: bigMaskedAnswer }) },
      });

      const text = contentOf(run.results[0]);
      expect(text).toBe('x'.repeat(2_000_000));
    },
    { timeout: 60000 },
  );
});
