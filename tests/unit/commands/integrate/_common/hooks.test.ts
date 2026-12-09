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

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'bun:test';

import type { IntegrationContext } from '@/core/framework/features';

import {
  assertSafeSonarProjectKeyForHookScript,
  buildUnixHookScript,
  buildWindowsHookScript,
  createAgentHookEntry,
  quoteWindowsHookScriptPath,
  removeAgentHooks,
  resolveAgentHookCommand,
  shellQuoteBash,
  UNIX_SONAR_COMMAND_GUARD,
  upsertAgentHooks,
  WINDOWS_SONAR_COMMAND_GUARD,
} from '../../../../../src/commands/integrate/_common/hooks.ts';
import type { ManagedHookEntry } from '../../../../../src/commands/integrate/_common/types.ts';

const IS_WINDOWS = process.platform === 'win32';

describe('buildUnixHookScript', () => {
  it('starts with a bash shebang, includes the command guard, and delegates to the sonar hook subcommand', () => {
    const body = buildUnixHookScript('claude-pre-tool-use');
    expect(body.startsWith('#!/bin/bash\n')).toBe(true);
    expect(body).toContain(UNIX_SONAR_COMMAND_GUARD);
    expect(body).toContain('sonar hook claude-pre-tool-use');
  });

  it('is a thin launcher: carries no analysis logic of its own', () => {
    const body = buildUnixHookScript('claude-post-tool-use');
    expect(body).not.toContain('sonar analyze');
    expect(body).not.toContain('sonar secret check');
    expect(body).not.toContain('--project');
    expect(body).not.toContain('permissionDecision');
    expect(body).not.toContain('sed -n');
    expect(body).not.toContain('mktemp');
  });
});

describe('buildWindowsHookScript', () => {
  it('includes the command guard, reads stdin, pipes it to the subcommand, and propagates exit code', () => {
    const body = buildWindowsHookScript('claude-pre-tool-use');
    expect(body).toContain(WINDOWS_SONAR_COMMAND_GUARD);
    expect(body).toContain('$stdinData = [Console]::In.ReadToEnd()');
    expect(body).toContain('$stdinData | & sonar hook claude-pre-tool-use');
    expect(body).toContain('exit $LASTEXITCODE');
  });

  it('is a thin launcher: carries no analysis logic of its own', () => {
    const body = buildWindowsHookScript('claude-post-tool-use');
    expect(body).not.toContain('sonar analyze');
    expect(body).not.toContain('sonar secret check');
    expect(body).not.toContain('--project');
    expect(body).not.toContain('permissionDecision');
  });
});

describe('assertSafeSonarProjectKeyForHookScript', () => {
  it('accepts typical SonarQube project keys', () => {
    expect(() => assertSafeSonarProjectKeyForHookScript('SonarSource_sonarqube-cli')).not.toThrow();
  });

  it('rejects keys with shell metacharacters', () => {
    expect(() => assertSafeSonarProjectKeyForHookScript('$(id)')).toThrow();
    expect(() => assertSafeSonarProjectKeyForHookScript('my project')).toThrow();
  });
});

describe('shellQuoteBash', () => {
  it('wraps values in single quotes', () => {
    expect(shellQuoteBash('a:b')).toBe("'a:b'");
  });
});

describe('quoteWindowsHookScriptPath', () => {
  it('wraps the path in double quotes so spaces survive PowerShell -File parsing', () => {
    expect(quoteWindowsHookScriptPath('C:/Users/Jane Doe/.claude/hooks/x.ps1')).toBe(
      '"C:/Users/Jane Doe/.claude/hooks/x.ps1"',
    );
  });
});

describe('resolveAgentHookCommand', () => {
  const fakeContext = (targetRoot: string, scope: 'global' | 'project'): IntegrationContext =>
    ({
      targetRoot,
      scope,
      attrs: {},
      state: {} as never,
      executionMode: 'install',
      resolvedDependencies: new Map(),
    }) as unknown as IntegrationContext;

  const SCRIPT = 'sonar-secrets/build-scripts/pretool-secrets';

  it.skipIf(IS_WINDOWS)(
    'single-quotes an absolute global path that contains a space (Unix)',
    () => {
      const command = resolveAgentHookCommand(
        fakeContext('/Users/Jane Doe/proj', 'global'),
        '.claude',
        SCRIPT,
      );
      expect(command).toBe(
        "'/Users/Jane Doe/proj/.claude/hooks/sonar-secrets/build-scripts/pretool-secrets.sh'",
      );
    },
  );

  it.skipIf(IS_WINDOWS)(
    'escapes an embedded apostrophe in targetRoot so the path stays a single Bash argument (Unix)',
    () => {
      const command = resolveAgentHookCommand(
        fakeContext("/Users/O'Brien/proj", 'global'),
        '.claude',
        SCRIPT,
      );
      // Close quote, escaped literal apostrophe, reopen quote: 'O'\''Brien'
      expect(command).toBe(
        "'/Users/O'\\''Brien/proj/.claude/hooks/sonar-secrets/build-scripts/pretool-secrets.sh'",
      );
      // Marker still present for idempotency matching.
      expect(command).toContain('sonar-secrets');
    },
  );

  it.skipIf(IS_WINDOWS)('single-quotes the relative project-scope path (Unix)', () => {
    const command = resolveAgentHookCommand(fakeContext('/tmp/proj', 'project'), '.claude', SCRIPT);
    expect(command).toBe("'.claude/hooks/sonar-secrets/build-scripts/pretool-secrets.sh'");
  });

  it.skipIf(!IS_WINDOWS)(
    'double-quotes an absolute global path that contains a space (Windows)',
    () => {
      const command = resolveAgentHookCommand(
        fakeContext('C:/Users/Jane Doe/proj', 'global'),
        '.claude',
        SCRIPT,
      );
      expect(command).toContain('powershell -NoProfile -ExecutionPolicy Bypass -File "');
      expect(command).toContain('/Jane Doe/');
      expect(command.endsWith('pretool-secrets.ps1"')).toBe(true);
    },
  );

  it.skipIf(IS_WINDOWS)(
    'the generated command executes through /bin/sh when the path contains a space and an apostrophe',
    () => {
      const base = mkdtempSync(join(tmpdir(), 'sonar-hook-exec-'));
      try {
        // A global-scope absolute path is what carries the space into the command.
        const targetRoot = join(base, "o'brien project dir");
        const scriptDir = join(targetRoot, '.claude', 'hooks', 'sonar-secrets', 'build-scripts');
        mkdirSync(scriptDir, { recursive: true });
        const scriptFile = join(scriptDir, 'pretool-secrets.sh');
        writeFileSync(scriptFile, '#!/bin/sh\necho HOOK_RAN\n');
        chmodSync(scriptFile, 0o755);

        const command = resolveAgentHookCommand(
          fakeContext(targetRoot, 'global'),
          '.claude',
          SCRIPT,
        );
        // Precondition: this is the bug scenario — the command really contains a space.
        expect(command).toContain(' ');

        // The agent runs the stored command through a shell; the quoting must let it execute.
        expect(execFileSync('/bin/sh', ['-c', command], { encoding: 'utf-8' }).trim()).toBe(
          'HOOK_RAN',
        );

        // Negative control: the same path unquoted is split / mis-parsed by the shell and fails.
        // (stdio: 'ignore' keeps the expected shell error off the test log.)
        expect(() => execFileSync('/bin/sh', ['-c', scriptFile], { stdio: 'ignore' })).toThrow();
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
  );
});

describe('upsertAgentHooks idempotency', () => {
  const fakeContext = {
    targetRoot: '/Users/Jane Doe/proj',
    scope: 'global',
    attrs: {},
    state: {} as never,
    executionMode: 'install',
    resolvedDependencies: new Map(),
  } as unknown as IntegrationContext;

  it('does not duplicate the entry when re-run with a quoted path', () => {
    const entry = createAgentHookEntry(
      fakeContext,
      '.claude',
      'PreToolUse',
      'Read',
      'sonar-secrets',
      'sonar-secrets/build-scripts/pretool-secrets',
    );

    const first = upsertAgentHooks(null, [entry]);
    const second = upsertAgentHooks(first, [entry]);

    expect(second.hooks?.PreToolUse).toHaveLength(1);
  });

  it('replaces a previously-unquoted entry (upgrade path) instead of shadowing it', () => {
    // Simulate a settings.json written by an older CLI: bare, unquoted path.
    const legacy = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Read',
            hooks: [
              {
                type: 'command',
                command:
                  '/Users/Jane Doe/proj/.claude/hooks/sonar-secrets/build-scripts/pretool-secrets.sh',
                timeout: 60,
              },
            ],
          },
        ],
      },
    };
    const entry = createAgentHookEntry(
      fakeContext,
      '.claude',
      'PreToolUse',
      'Read',
      'sonar-secrets',
      'sonar-secrets/build-scripts/pretool-secrets',
    );

    const result = upsertAgentHooks(legacy, [entry]);

    expect(result.hooks?.PreToolUse).toHaveLength(1);
    // The retained entry is the freshly-quoted one.
    expect(result.hooks?.PreToolUse?.[0].hooks[0].command).toBe(entry.hookConfig.hooks[0].command);
  });
});

describe('hook documents with user-defined hooks', () => {
  const promptHook: unknown = {
    matcher: 'Read',
    hooks: [{ type: 'prompt', prompt: 'Check that this read is safe' }],
  };

  it('upsertAgentHooks keeps a prompt-type hook', () => {
    const entry: ManagedHookEntry = {
      eventType: 'PreToolUse',
      marker: 'sonar-secrets',
      hookConfig: {
        matcher: 'Read',
        hooks: [{ type: 'command', command: 'sonar-secrets', timeout: 60 }],
      },
    };

    const result = upsertAgentHooks({ hooks: { PreToolUse: [promptHook] } }, [entry]);

    expect(result.hooks?.PreToolUse as unknown).toEqual([promptHook, entry.hookConfig]);
  });

  it('removeAgentHooks keeps a prompt-type hook', () => {
    const result = removeAgentHooks({ hooks: { PreToolUse: [promptHook] } }, ['sonar-secrets']);

    expect(result.hooks?.PreToolUse as unknown).toEqual([promptHook]);
  });

  it('ignores an entry without a hooks array instead of throwing', () => {
    const entryWithoutHooks = { matcher: 'Read' };

    const result = removeAgentHooks({ hooks: { PreToolUse: [entryWithoutHooks] } }, [
      'sonar-secrets',
    ]);

    expect(result.hooks?.PreToolUse as unknown).toEqual([entryWithoutHooks]);
  });

  it('removeAgentHooks keeps a non-array event value unchanged', () => {
    const result = removeAgentHooks({ hooks: { PreToolUse: 'x' } }, ['sonar-secrets']);

    expect(result.hooks?.PreToolUse as unknown).toBe('x');
  });

  it('upsertAgentHooks fails with a clear error on a non-array event value', () => {
    const entry: ManagedHookEntry = {
      eventType: 'PreToolUse',
      marker: 'sonar-secrets',
      hookConfig: {
        matcher: 'Read',
        hooks: [{ type: 'command', command: 'sonar-secrets', timeout: 60 }],
      },
    };

    expect(() => upsertAgentHooks({ hooks: { PreToolUse: 'x' } }, [entry])).toThrow(
      'The "PreToolUse" hooks in the agent settings must be a list',
    );
  });
});
