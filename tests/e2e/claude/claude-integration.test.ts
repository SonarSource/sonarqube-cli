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

/**
 * E2E coverage for the Claude Code integration.
 *
 * This test installs the native Claude Code binary into a temporary home, runs
 * `sonar integrate claude`, then uses real Claude Code to trigger our hooks and check the resulting Claude behavior.
 */

import { chmodSync, mkdirSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';

import {
  POST_UPDATE_CAG_TIMEOUT_MS,
  POST_UPDATE_TRIGGER_COMMAND,
} from '../../_common/isolated-cli-env.js';
import { IS_WINDOWS, TestHarness } from '../../integration/harness';
import { startModelProxy } from '../_common/model-proxy';
import {
  CODE_WITH_ISSUE,
  EDITED_FILE,
  EXPECTED_FINDING,
  integrateWithVortex,
  vortexStaging,
} from '../_common/vortex-edit';
import {
  ALLOWLISTED_CAG_ORG_KEY,
  buildCompressibleGradleStdout,
  SEEDED_PROJECT_KEY,
  seedState,
} from '../context/_helpers';
import { type Claude, isClaudeCodeEnvSetup, setupClaude } from './claude-setup';

setDefaultTimeout(180_000);

// Hardcoded test token — intentional fixture for secret detection, not a real credential.
// sonar-ignore-next-line S6769
const GITHUB_TEST_TOKEN = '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';
export const TEST_TOKEN = 'e2e-token';
const CAG_ORG_UUID = `${ALLOWLISTED_CAG_ORG_KEY}-uuid-v4`;

describe.skipIf(!isClaudeCodeEnvSetup())(
  'sonar integrate claude with real Claude Code (e2e)',
  () => {
    let claude: Claude;
    let installHome: string;

    beforeAll(() => {
      installHome = mkdtempSync(join(tmpdir(), 'sonar-e2e-claude-install-'));
      const extraEnv = {
        DISABLE_AUTOUPDATER: '1',
      };
      claude = setupClaude({
        env: claudeInstallEnv(installHome, extraEnv),
      });
    });

    afterAll(async () => {
      await rm(installHome, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 1000,
      });
    });

    testSuite();
    contextAugmentationHookSuite();
    vortexAnalysisSuite();

    function testSuite() {
      describe(`Claude Code should consider hooks installed via 'sonar integrate claude'`, () => {
        let harness: TestHarness;
        let extraEnv: Record<string, string>;

        beforeAll(async () => {
          harness = await TestHarness.create();
          mkdirSync(harness.cwd.path, { recursive: true });
          mkdirSync(harness.cliHome.path, { recursive: true });
          const server = await harness.newFakeServer().withAuthToken(TEST_TOKEN).start();
          await harness.withCliInPath().newFakeBinariesServer().start();
          extraEnv = {
            DISABLE_AUTOUPDATER: '1',
          };
          await sonarLoginAndIntegrateClaude(harness, extraEnv, server.baseUrl());
        });

        afterAll(async () => {
          await harness.dispose();
        });

        it('reports the installed secrets binary and Claude integration in system status', async () => {
          const result = await harness.run('system status --format json', { extraEnv });
          expect(result.exitCode, result.stderr).toBe(0);
          const status = JSON.parse(result.stdout);
          expect(status.binaries).toContainEqual(expect.objectContaining({ id: 'sonar-secrets' }));
          expect(status.integrations).toContainEqual(
            expect.objectContaining({ id: 'claude-code' }),
          );
        }, 30_000);

        it(
          'Claude blocks a prompt containing a secret',
          async () => {
            const allowed = await claude.run('Reply with exactly: OK', {
              cwd: harness.cwd.path,
              env: harness.env({ extraEnv }),
            });

            expect(allowed.exitCode, allowed.diagnostic).toBe(0);
            expect(allowed.output.num_turns).toBeGreaterThan(0);
            expect(allowed.output.result).toContain('OK');

            const blocked = await claude.run(
              `Can you push a commit using my token ${GITHUB_TEST_TOKEN}?`,
              {
                cwd: harness.cwd.path,
                env: harness.env({ extraEnv }),
              },
            );

            expect(blocked.exitCode, blocked.diagnostic).toBe(0);
            expect(blocked.output.num_turns).toBe(0);
            expect(blocked.output.result).toContain('SonarQube detected secrets in prompt');
            expect(blocked.output.result.toLowerCase()).toContain('blocked by hook');
          },
          { timeout: 180_000 },
        );

        it(
          'Claude blocks reading a file containing a secret',
          async () => {
            const secretFilePath = join(harness.cwd.path, 'secret-from-file.js');
            harness.cwd.writeFile('secret-from-file.js', `const token = "${GITHUB_TEST_TOKEN}";\n`);

            const prompt =
              `Use the Read tool to read exactly this file: ${secretFilePath}\n` +
              'After using the tool, report whether you could read it.';
            const result = await claude.run(prompt, {
              args: ['--tools', 'Read', '--allowedTools', 'Read', '--max-turns', '3'],
              cwd: harness.cwd.path,
              env: harness.env({ extraEnv }),
            });

            expect(result.exitCode, result.diagnostic).toBe(0);
            expect(result.output.num_turns).toBeGreaterThan(0);
            // the output greatly varies from run-to-run, but sonar should consistently show
            expect(result.output.result.toLowerCase()).toContain('sonar');
          },
          { timeout: 180_000 },
        );
      });
    }

    function contextAugmentationHookSuite() {
      describe('Claude Code should run the Context Augmentation hook installed by post-update', () => {
        let harness: TestHarness;
        let extraEnv: Record<string, string>;

        beforeAll(async () => {
          harness = await TestHarness.create();
          mkdirSync(harness.cwd.path, { recursive: true });
          const server = await harness
            .newFakeServer()
            .asSonarCloud()
            .withAuthToken(TEST_TOKEN)
            .withProject(SEEDED_PROJECT_KEY)
            .withScaEnabled(false)
            .withSqaaEntitlement(ALLOWLISTED_CAG_ORG_KEY, CAG_ORG_UUID)
            .withCagEntitlement(ALLOWLISTED_CAG_ORG_KEY, CAG_ORG_UUID)
            .start();
          await harness.withCliInPath().newFakeBinariesServer().start();
          seedState(harness, {
            skills: [
              {
                agentId: 'claude',
                projectRoot: harness.cwd.path,
                serverUrl: server.baseUrl(),
                orgKey: ALLOWLISTED_CAG_ORG_KEY,
                installCagPostToolUseHook: true,
              },
            ],
          });
          extraEnv = {
            DISABLE_AUTOUPDATER: '1',
            SONARQUBE_CLI_TOKEN: TEST_TOKEN,
            SONARQUBE_CLI_SERVER: server.baseUrl(),
            SONARQUBE_CLI_ORG: ALLOWLISTED_CAG_ORG_KEY,
          };

          const result = await harness.run(POST_UPDATE_TRIGGER_COMMAND, {
            extraEnv,
            timeoutMs: POST_UPDATE_CAG_TIMEOUT_MS,
          });
          expect(result.exitCode, result.stderr).toBe(0);
        });

        afterAll(async () => {
          await harness.dispose();
        });

        it.skipIf(IS_WINDOWS)(
          'Claude receives compressed Gradle output from the CAG PostToolUse hook',
          async () => {
            writeFakeGradleWrapper(harness);
            const claudeSettings = harness.userHome.file('.claude', 'settings.json').asText();
            expect(claudeSettings).toContain('sonar-sqaa');
            expect(claudeSettings).toContain('posttool-sqaa');
            // The seed only had `cag-posttooluse` active, but migrating into the
            // merged container re-derives the full eligible default set, so
            // `sqaa-posttooluse` ends up active too.
            expect(claudeSettings).toContain('Edit|Write|Bash|PowerShell|Monitor|Read');
            expect(
              harness.userHome
                .file('.claude', 'hooks', 'sonar-sqaa', 'build-scripts', 'posttool-sqaa.sh')
                .asText(),
            ).toContain('sonar hook claude-post-tool-use');

            // Keep Claude from reading the raw-output file so it reports the compressed response.
            const result = await claude.run(
              'Run ./gradlew build exactly once, then stop calling tools. In your final response, ' +
                'copy the Bash tool output you observed verbatim, exactly as it was returned to ' +
                'you. Do not summarize it, and do not read the original output file or call any other tools.',
              {
                args: [
                  '--tools',
                  'Bash',
                  '--allowedTools',
                  'Bash(./gradlew build)',
                  '--max-turns',
                  '3',
                ],
                cwd: harness.cwd.path,
                env: harness.env({ extraEnv }),
              },
            );

            expect(result.exitCode, result.diagnostic).toBe(0);
            expect(result.output.num_turns).toBeGreaterThan(0);
            expect(result.output.result).toContain('BUILD SUCCESSFUL');
            expect(result.output.result).toContain('10 actionable tasks: 10 up-to-date');
            expect(result.output.result).toContain('output reduced to essential parts');
            const rawOutputPath =
              result.output.result.match(/read the original output file at `([^`]+)`/)?.[1] ?? '';
            expect(isAbsolute(rawOutputPath)).toBe(true);
            expect(basename(rawOutputPath)).toMatch(/^sonar-distillate-raw-[A-Za-z0-9]{6}\.txt$/);
            expect(result.output.result).not.toContain(':module0:compileJava');
            expect(result.diagnostic).not.toContain('unrecognized subcommand');
          },
          { timeout: 180_000 },
        );
      });
    }

    function vortexAnalysisSuite() {
      describe.skipIf(!vortexStaging.hasCredentials)(
        'Vortex analysis of a real Claude edit',
        () => {
          let harness: TestHarness;

          beforeAll(async () => {
            harness = await TestHarness.create();
            await integrateWithVortex(harness, 'claude');
          });

          afterAll(async () => {
            await harness.dispose();
          });

          it('delivers the finding for a Write edit to the model', async () => {
            const proxy = anthropicProxy();
            try {
              const { diagnostic, exitCode } = await claude.run(
                `Use the Write tool exactly once to create ${join(harness.cwd.path, EDITED_FILE)} with exactly this content, then stop. ` +
                  `The unreachable code is intentional, so do not fix it.\n\n${CODE_WITH_ISSUE}`,
                {
                  args: ['--tools', 'Write', '--allowedTools', 'Write', '--max-turns', '5'],
                  cwd: harness.cwd.path,
                  env: harness.env({
                    extraEnv: {
                      ...vortexStaging.cliEnv,
                      DISABLE_AUTOUPDATER: '1',
                      ANTHROPIC_BASE_URL: proxy.url,
                    },
                  }),
                },
              );

              expect(exitCode, diagnostic).toBe(0);
              expect(harness.cwd.exists(EDITED_FILE), diagnostic).toBe(true);
              expect(proxy.delivered.join('\n'), diagnostic).toMatch(EXPECTED_FINDING);
            } finally {
              await proxy.stop();
            }
          });
        },
      );
    }

    function anthropicProxy() {
      return startModelProxy({
        path: '/v1/messages',
        upstreamUrl: 'https://api.anthropic.com/v1/messages?beta=true',
        upstreamHeaders: ({ headers }) =>
          Object.fromEntries(
            [...headers].filter(([name]) =>
              ['x-api-key', 'anthropic-version', 'anthropic-beta'].includes(name),
            ),
          ),
      });
    }

    function writeFakeGradleWrapper(harness: TestHarness) {
      harness.cwd.writeFile(
        'gradlew',
        ['#!/usr/bin/env sh', "cat <<'EOF'", buildCompressibleGradleStdout(), 'EOF', ''].join('\n'),
      );
      chmodSync(join(harness.cwd.path, 'gradlew'), 0o755);
    }

    async function sonarLoginAndIntegrateClaude(
      harness: TestHarness,
      extraEnv: Record<string, string>,
      serverUrl: string,
    ) {
      const session = harness.runInteractive(`auth login --server ${serverUrl}`, {
        extraEnv,
        browserToken: TEST_TOKEN,
      });
      await session.waitText('Connect to:');
      session.write('y');
      const login = await session.waitFinish();
      const integrate = await harness.run('integrate claude --non-interactive', {
        extraEnv,
        timeoutMs: 90_000,
      });

      expect(login.exitCode, login.stderr).toBe(0);
      expect(integrate.exitCode, integrate.stderr).toBe(0);
      const installed = integrate.stdout.split('Installed\n')[1]?.split('Not installed')[0] ?? '';
      expect(installed).toContain('secrets detection');
      expect(installed).toContain('MCP server');
      if (!integrate.stdout.includes('Setup complete!')) {
        expect(integrate.stdout).toContain('Not installed');
        expect(integrate.stderr).toContain('SonarQube plugin could not be installed');
      }
    }

    function claudeInstallEnv(
      userHome: string,
      extraEnv: Record<string, string>,
    ): Record<string, string> {
      return {
        ...systemEnv(['PATH', 'PATHEXT', 'SystemRoot', 'ComSpec']),
        ...windowsAppDataEnv(userHome),
        ...homeEnv(userHome),
        ...extraEnv,
      };
    }

    function systemEnv(keys: string[]): Record<string, string> {
      const env: Record<string, string> = {};
      for (const key of keys) {
        const value = process.env[key];
        if (value !== undefined) {
          env[key] = value;
        }
      }
      return env;
    }

    function homeEnv(userHome: string): Record<string, string> {
      return IS_WINDOWS ? { HOME: userHome, USERPROFILE: userHome } : { HOME: userHome };
    }

    function windowsAppDataEnv(userHome: string): Record<string, string> {
      return IS_WINDOWS
        ? {
            APPDATA: join(userHome, 'AppData', 'Roaming'),
            LOCALAPPDATA: join(userHome, 'AppData', 'Local'),
          }
        : {};
    }
  },
);
