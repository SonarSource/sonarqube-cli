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

import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { type CliRuntime } from '@/core/commands/cli-runtime.ts';
import { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { CURSOR_IGNORE_FILE, EXIT_CODE_SECRETS_FOUND } from '@/core/config-constants.ts';
import * as installSecrets from '@/core/host/install/secrets.ts';
import { okAsync } from '@/core/result.ts';

import * as analyzeSecrets from '../../../../src/commands/analyze/secrets.ts';
import { cursorPreFileRead } from '../../../../src/commands/hook/cursor-pre-file-read.ts';
import {
  SECRETS_INACTIVE_BINARY_MISSING,
  SECRETS_INACTIVE_UNAUTHENTICATED,
} from '../../../../src/commands/hook/hook-dependencies.ts';
import * as stdinModule from '../../../../src/commands/hook/stdin.ts';
import { FakeConsole } from '../../../_common/fake-console.ts';
import { mockAuthResolver } from '../../../_common/mock-auth-resolver.ts';

const TEST_FILE = '/sonar-test/secret.ts';
const SECRET_CONTENT = 'const secret = "ghp_test";';

const FAKE_AUTH = new ResolvedAuth({
  token: 'tok',
  serverUrl: 'https://sonarcloud.io',
  connectionType: 'cloud',
  source: 'state' as const,
  orgKey: 'myorg',
});

let runtime: CliRuntime;

function makeCtx() {
  return new CommandInvocationContext(new FakeConsole(), undefined, runtime);
}

async function expectCursorDeny(result: Promise<unknown>): Promise<void> {
  let error: unknown;
  try {
    await result;
  } catch (caught) {
    error = caught;
  }
  expect(error).toMatchObject({ exitCode: 2, message: 'Grok Build blocked file access.' });
}

describe('cursorPreFileRead', () => {
  let stdoutSpy: ReturnType<typeof spyOn>;
  let resolveAuthSpy: ReturnType<typeof spyOn>;
  let readStdinJsonSpy: ReturnType<typeof spyOn>;
  let resolveSecretsBinaryPathSpy: ReturnType<typeof spyOn>;
  let runSecretsBinaryOnStreamSpy: ReturnType<typeof spyOn>;
  let existsSyncSpy: ReturnType<typeof spyOn>;
  let readFileSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    stdoutSpy = spyOn(process.stdout, 'write').mockImplementation(
      (_data: unknown, cb?: unknown) => {
        if (typeof cb === 'function') cb();
        return true;
      },
    );
    const mocked = mockAuthResolver(FAKE_AUTH);
    runtime = mocked.runtime;
    resolveAuthSpy = mocked.resolveAuthSpy;
    readStdinJsonSpy = spyOn(stdinModule, 'readStdinJson').mockResolvedValue({
      file_path: TEST_FILE,
      content: SECRET_CONTENT,
    });
    resolveSecretsBinaryPathSpy = spyOn(installSecrets, 'resolveSecretsBinaryPath').mockReturnValue(
      '/usr/bin/sonar-secrets',
    );
    runSecretsBinaryOnStreamSpy = spyOn(
      analyzeSecrets,
      'runSecretsBinaryOnStream',
    ).mockResolvedValue({
      exitCode: 0,
      stdout: '',
      stderr: '',
    });
    existsSyncSpy = spyOn(fs, 'existsSync').mockReturnValue(true);
    readFileSpy = spyOn(fsPromises, 'readFile').mockResolvedValue(SECRET_CONTENT);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    resolveAuthSpy.mockRestore();
    readStdinJsonSpy.mockRestore();
    resolveSecretsBinaryPathSpy.mockRestore();
    runSecretsBinaryOnStreamSpy.mockRestore();
    existsSyncSpy.mockRestore();
    readFileSpy.mockRestore();
  });

  it('blocks with deny JSON when secrets are found in payload content', async () => {
    runSecretsBinaryOnStreamSpy.mockResolvedValue({
      exitCode: EXIT_CODE_SECRETS_FOUND,
      stdout: '',
      stderr: '',
    });

    readStdinJsonSpy.mockResolvedValue({
      file_path: TEST_FILE,
      content: SECRET_CONTENT,
      conversation_id: 'cursor-session',
    });
    const ctx = makeCtx();
    await expectCursorDeny(cursorPreFileRead(ctx));

    expect(runSecretsBinaryOnStreamSpy).toHaveBeenCalledWith(
      '/usr/bin/sonar-secrets',
      expect.anything(),
      expect.any(Object),
      60_000,
    );
    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    const output = JSON.parse((stdoutSpy.mock.calls[0][0] as string).trim());
    expect(output.permission).toBe('deny');
    expect(ctx.telemetryFacts()).toHaveLength(1);
    expect(ctx.currentAgentSessionId()).toBe('cursor-session');
  });

  it('keeps the stats fact for postAction to commit on deny', async () => {
    runSecretsBinaryOnStreamSpy.mockResolvedValue({
      exitCode: EXIT_CODE_SECRETS_FOUND,
      stdout: '',
      stderr: '',
    });

    const ctx = makeCtx();
    await expectCursorDeny(cursorPreFileRead(ctx));

    expect(ctx.statsFacts()).toHaveLength(1);
  });

  it('returns without scanning when file path and content are missing', async () => {
    readStdinJsonSpy.mockResolvedValue({});

    await cursorPreFileRead(makeCtx());

    expect(runSecretsBinaryOnStreamSpy).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('scans file from disk when content is omitted but file_path is present', async () => {
    readStdinJsonSpy.mockResolvedValue({ file_path: TEST_FILE });

    await cursorPreFileRead(makeCtx());

    expect(readFileSpy).toHaveBeenCalledWith(TEST_FILE, 'utf-8');
    expect(runSecretsBinaryOnStreamSpy).toHaveBeenCalledWith(
      '/usr/bin/sonar-secrets',
      expect.anything(),
      expect.any(Object),
      60_000,
    );
  });

  it('sends exact UTF-8 bytes with a workspace-relative filename', async () => {
    const content = '// café\nconst value = "different from disk";\n';
    readStdinJsonSpy.mockResolvedValue({
      file_path: '/workspace/tests/fixture.ts',
      content,
      workspace_roots: ['/workspace'],
    });
    await cursorPreFileRead(makeCtx());

    const batch = runSecretsBinaryOnStreamSpy.mock.calls[0][1] as AsyncIterable<Buffer>;
    const chunks: Buffer[] = [];
    for await (const chunk of batch) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString('utf-8')).toBe(
      `scan cursor\n${Buffer.byteLength(content)} tests/fixture.ts\n${content}\n`,
    );
    expect(readFileSpy).not.toHaveBeenCalled();
  });

  it('scans unencodable filenames as text', async () => {
    readStdinJsonSpy.mockResolvedValue({ file_path: 'line\nbreak.ts', content: SECRET_CONTENT });
    const textSpy = spyOn(analyzeSecrets, 'runSecretsBinaryOnText').mockResolvedValue({
      exitCode: 0,
      stdout: '',
      stderr: '',
    });
    try {
      await cursorPreFileRead(makeCtx());
      expect(textSpy).toHaveBeenCalledWith(
        '/usr/bin/sonar-secrets',
        SECRET_CONTENT,
        expect.any(Object),
      );
      expect(runSecretsBinaryOnStreamSpy).not.toHaveBeenCalled();
    } finally {
      textSpy.mockRestore();
    }
  });

  it('denies with the unauthenticated message and exits 2 when auth is unavailable', async () => {
    resolveAuthSpy.mockReturnValue(okAsync(null));

    await expectCursorDeny(cursorPreFileRead(makeCtx()));

    expect(runSecretsBinaryOnStreamSpy).not.toHaveBeenCalled();
    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    const output = JSON.parse((stdoutSpy.mock.calls[0][0] as string).trim());
    expect(output.permission).toBe('deny');
    expect(output.user_message).toBe(SECRETS_INACTIVE_UNAUTHENTICATED);
  });

  it('denies with the binary-missing message and exits 2 when the analyzer is not installed', async () => {
    resolveSecretsBinaryPathSpy.mockReturnValue(null);

    await expectCursorDeny(cursorPreFileRead(makeCtx()));

    expect(runSecretsBinaryOnStreamSpy).not.toHaveBeenCalled();
    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    const output = JSON.parse((stdoutSpy.mock.calls[0][0] as string).trim());
    expect(output.permission).toBe('deny');
    expect(output.user_message).toBe(SECRETS_INACTIVE_BINARY_MISSING);
  });
});

describe('cursorPreFileRead — .cursorignore side effect', () => {
  let projectRoot: string;
  let stdoutSpy: ReturnType<typeof spyOn>;
  let resolveAuthSpy: ReturnType<typeof spyOn>;
  let readStdinJsonSpy: ReturnType<typeof spyOn>;
  let resolveSecretsBinaryPathSpy: ReturnType<typeof spyOn>;
  let runSecretsBinaryOnStreamSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'cursor-pre-file-read-'));

    stdoutSpy = spyOn(process.stdout, 'write').mockImplementation(
      (_data: unknown, cb?: unknown) => {
        if (typeof cb === 'function') cb();
        return true;
      },
    );
    const mocked = mockAuthResolver(FAKE_AUTH);
    runtime = mocked.runtime;
    resolveAuthSpy = mocked.resolveAuthSpy;
    readStdinJsonSpy = spyOn(stdinModule, 'readStdinJson');
    resolveSecretsBinaryPathSpy = spyOn(installSecrets, 'resolveSecretsBinaryPath').mockReturnValue(
      '/usr/bin/sonar-secrets',
    );
    runSecretsBinaryOnStreamSpy = spyOn(
      analyzeSecrets,
      'runSecretsBinaryOnStream',
    ).mockResolvedValue({
      exitCode: EXIT_CODE_SECRETS_FOUND,
      stdout: '',
      stderr: '',
    });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    resolveAuthSpy.mockRestore();
    readStdinJsonSpy.mockRestore();
    resolveSecretsBinaryPathSpy.mockRestore();
    runSecretsBinaryOnStreamSpy.mockRestore();
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('appends file path to .cursorignore on deny', async () => {
    const filePath = join(projectRoot, 'src', 'secret.ts');
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, SECRET_CONTENT);

    readStdinJsonSpy.mockResolvedValue({
      file_path: filePath,
      content: SECRET_CONTENT,
      workspace_roots: [projectRoot],
    });

    await expectCursorDeny(cursorPreFileRead(makeCtx()));

    const ignoreContent = readFileSync(join(projectRoot, CURSOR_IGNORE_FILE), 'utf-8');
    expect(ignoreContent).toContain('src/secret.ts');
  });

  it('does not append to .cursorignore when no file path is available', async () => {
    const textSpy = spyOn(analyzeSecrets, 'runSecretsBinaryOnText').mockResolvedValue({
      exitCode: EXIT_CODE_SECRETS_FOUND,
      stdout: '',
      stderr: '',
    });
    readStdinJsonSpy.mockResolvedValue({ content: SECRET_CONTENT, workspace_roots: [projectRoot] });

    await expectCursorDeny(cursorPreFileRead(makeCtx()));

    expect(textSpy).toHaveBeenCalledWith(
      '/usr/bin/sonar-secrets',
      SECRET_CONTENT,
      expect.any(Object),
    );
    textSpy.mockRestore();
    expect(() => readFileSync(join(projectRoot, CURSOR_IGNORE_FILE))).toThrow();
  });
});
