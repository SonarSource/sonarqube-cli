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

import { CommandFailedError } from '@/core/commands/command-error.ts';

// Stdin reader used by all sonar callback handlers.
// Hook agents pipe their JSON event payload to the callback process via stdin.

const STDIN_TIMEOUT_MS = 5000;

export interface PushRef {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

/**
 * Read git pre-push refs from stdin.
 * Git passes refs as raw space-separated lines: <localRef> <localSha> <remoteRef> <remoteSha>
 * Returns an empty array on timeout or error.
 */
export async function readGitPushRefs(): Promise<PushRef[]> {
  let raw: string;
  try {
    raw = await readRawStdin();
  } catch {
    return []; // timeout or read error — allow the push
  }
  return raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [localRef, localSha, remoteRef, remoteSha] = line.split(' ');
      return { localRef, localSha, remoteRef, remoteSha };
    })
    .filter((r) => r.localSha && r.remoteSha);
}

/**
 * Read stdin, parse as JSON, and return the result typed as T.
 * Throws if stdin is not valid JSON or if the read times out.
 *
 * Strips any non-JSON framing bytes before the first `{` or `[` and after the
 * last `}` or `]` to handle hook runners (e.g. Cursor ≥ 3.8.11) that wrap the
 * JSON payload with framing bytes.
 */
export async function readStdinJson<T>(): Promise<T> {
  return parseStdinJson(await readRawStdin()) as T;
}

// false positive
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
export async function readStdinJsonWithRaw<T>(): Promise<{ raw: string; parsed: T }> {
  const raw = await readRawStdin();
  return { raw, parsed: parseStdinJson(raw) as T };
}

function parseStdinJson(raw: string): unknown {
  const jsonStart = raw.search(/[{[]/);
  const withoutPrefix = jsonStart > 0 ? raw.slice(jsonStart) : raw;
  const closeChar = withoutPrefix.startsWith('[') ? ']' : '}';
  const closeIdx = withoutPrefix.lastIndexOf(closeChar);
  const jsonStr =
    closeIdx >= 0 && closeIdx < withoutPrefix.length - 1
      ? withoutPrefix.slice(0, closeIdx + 1)
      : withoutPrefix;
  try {
    return JSON.parse(jsonStr);
  } catch {
    throw new CommandFailedError('Failed to parse stdin as JSON');
  }
}

export async function readRawStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const onData = (chunk: Buffer) => {
    chunks.push(chunk);
  };
  let resolveRead!: (value: string) => void;
  let rejectRead!: (reason: Error) => void;
  const readPromise = new Promise<string>((resolve, reject) => {
    resolveRead = resolve;
    rejectRead = reject;
  });
  const onEnd = () => {
    resolveRead(Buffer.concat(chunks).toString('utf-8'));
  };
  const onError = (err: Error) => {
    rejectRead(err);
  };

  process.stdin.on('data', onData);
  process.stdin.on('end', onEnd);
  process.stdin.on('error', onError);

  try {
    return await Promise.race([
      readPromise,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new CommandFailedError(`stdin read timed out after ${STDIN_TIMEOUT_MS}ms`));
        }, STDIN_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeoutId);
    process.stdin.off('data', onData);
    process.stdin.off('end', onEnd);
    process.stdin.off('error', onError);
    process.stdin.pause();
    // An idle pipe otherwise keeps the event loop alive after timeout.
    process.stdin.destroy();
  }
}
