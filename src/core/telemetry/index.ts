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

import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { type TelemetryFact } from '@/core/commands/invocation-context.ts';
import { disableHandleInheritance } from '@/core/host/windows-handle-inheritance.ts';

import { resolveTelemetryEgress } from './egress.ts';
import { isTelemetryEnabled } from './enabled.ts';
import { type CommandTelemetryIdentity, resolveCommandTelemetryIdentity } from './identity.ts';
import { identityCacheKey } from './identity-fetch.ts';
import {
  canEmitTelemetryEvents,
  emitTelemetryEvent,
  flushTelemetryEvents,
  type IdentityEmitOptions,
} from './telemetry-events.ts';

export const TELEMETRY_FLUSH_MODE_ENV = '__SQ_CLI_TELEMETRY_FLUSH__';

export type CommitTelemetryOptions = IdentityEmitOptions & {
  command?: string;
};

/**
 * Drain recorded telemetry facts through the generic telemetry emit, then spawn
 * the detached flush worker. Identity / invocation correlation are applied in
 * core; emit failures are swallowed.
 *
 * No-ops when called from within a flush worker (prevents infinite recursion).
 */
export async function commitTelemetryFacts(
  facts: readonly TelemetryFact[],
  options?: CommitTelemetryOptions,
): Promise<void> {
  if (process.env[TELEMETRY_FLUSH_MODE_ENV]) return;

  // Sequential: identity lookups for different connections would race on identity-cache.json.
  for (const { auth, facts: connectionFacts } of groupByConnection(facts, options?.auth)) {
    const identity = await resolveConnectionIdentity(auth);
    await Promise.allSettled(
      connectionFacts.map((fact) =>
        emitTelemetryEvent(fact.name, fact.payload as object, {
          eventTimestampMs: fact.timestamp,
          agentSessionId: options?.agentSessionId,
          auth,
          identity,
        }),
      ),
    );
  }

  scheduleTelemetryFlush(options?.command);
}

type ConnectionFacts = { auth: ResolvedAuth | null | undefined; facts: TelemetryFact[] };

function groupByConnection(
  facts: readonly TelemetryFact[],
  invocationAuth: ResolvedAuth | null | undefined,
): ConnectionFacts[] {
  const groups = new Map<string, ConnectionFacts>();
  for (const fact of facts) {
    const auth = fact.auth ?? invocationAuth;
    const key = connectionKey(auth);
    const group = groups.get(key);
    if (group) group.facts.push(fact);
    else groups.set(key, { auth, facts: [fact] });
  }
  return [...groups.values()];
}

function connectionKey(auth: ResolvedAuth | null | undefined): string {
  if (auth === undefined) return 'store-event';
  if (auth === null) return 'unauthenticated';
  return identityCacheKey(auth);
}

async function resolveConnectionIdentity(
  auth: ResolvedAuth | null | undefined,
): Promise<CommandTelemetryIdentity | undefined> {
  if (!auth || !canEmitTelemetryEvents()) return undefined;
  try {
    return await resolveCommandTelemetryIdentity(auth);
  } catch {
    return undefined;
  }
}

function canSendTelemetry(): boolean {
  const { kind } = resolveTelemetryEgress();
  return kind === 'production' || kind === 'telemetry-loopback';
}

/**
 * Spawn the detached flush worker when consent and egress allow it.
 * Called by {@link commitTelemetryFacts} after appending events.
 */
function scheduleTelemetryFlush(command: string | undefined): void {
  if (process.env[TELEMETRY_FLUSH_MODE_ENV]) return;
  if (!isTelemetryEnabled()) return;
  if (canSendTelemetry()) {
    spawnFlushWorker(command);
  }
}

/**
 * Spawn a detached child process that runs `sonar flush telemetry`.
 * proc.unref() lets the parent exit without waiting for the worker.
 */
function spawnFlushWorker(command: string | undefined) {
  const env = { ...process.env, [TELEMETRY_FLUSH_MODE_ENV]: '1' };

  // In dev mode we run bun directly
  // in compiled-binary mode the entry point is 'sonar'.
  const isDevMode = process.execPath.endsWith('bun');
  const cmd = isDevMode
    ? [process.execPath, process.argv[1], 'flush-telemetry']
    : [process.execPath, 'flush-telemetry'];

  if (command === 'hook' && process.platform === 'win32') {
    try {
      disableHandleInheritance();
    } catch {
      // The worker would hold the agent's pipe open after we exit.
      return;
    }
  }
  try {
    const proc = Bun.spawn(cmd, { env, stdio: ['ignore', 'ignore', 'ignore'], detached: true });
    proc.unref();
  } catch {
    // A telemetry worker failure must not fail the command that recorded the event.
  }
}

const FLUSH_TIMEOUT_MS = 60_000;

/**
 * Drain telemetry-events.ndjson to the telemetry backend, stopping after FLUSH_TIMEOUT_MS (1 minute).
 * Called by the hidden `sonar flush-telemetry` command.
 */
export async function flushTelemetry(): Promise<void> {
  if (!isTelemetryEnabled()) {
    return;
  }
  // Guarded here rather than inside flushTelemetryEvents, which stays an unconditional
  // drain: returning early leaves the queue on disk for a later attempt.
  if (!canSendTelemetry()) {
    return;
  }

  const deadline = Date.now() + FLUSH_TIMEOUT_MS;
  await flushTelemetryEvents(deadline);
}
