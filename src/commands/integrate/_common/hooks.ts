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

// Shared hook helpers used by the agent integrations.

import { join } from 'node:path';

import { CommandFailedError } from '@/core/commands/command-error.ts';
import type { IntegrationContext } from '@/core/framework/features';
import { PROJECT_KEY_SAFE_PATTERN } from '@/core/project-key.ts';

import type { HookCommand, HookConfig, HooksDocument, ManagedHookEntry } from './types.ts';

export const SONAR_SECRETS_MARKER = 'sonar-secrets';

export const UNIX_SONAR_COMMAND_GUARD = `if ! command -v sonar &> /dev/null; then
  exit 0
fi`;

export const WINDOWS_SONAR_COMMAND_GUARD = `if (-not (Get-Command sonar -ErrorAction SilentlyContinue)) {
    exit 0
}`;

export function buildUnixHookScript(subcommand: string, alternate?: string): string {
  const route = alternate
    ? `if [[ "$1" == '${alternate}' ]]; then\n  exec ${sonarHookCommand(alternate)}\nfi\n`
    : '';
  return `#!/bin/bash\n${UNIX_SONAR_COMMAND_GUARD}\n${route}${sonarHookCommand(subcommand)}\n`;
}

export function buildWindowsHookScript(subcommand: string, alternate?: string): string {
  const route = alternate
    ? `if ($args[0] -ceq '${alternate}') {\n    $stdinData | & ${sonarHookCommand(alternate)}\n    exit $LASTEXITCODE\n}\n`
    : '';
  return `${WINDOWS_SONAR_COMMAND_GUARD}\n$stdinData = [Console]::In.ReadToEnd()\n${route}$stdinData | & ${sonarHookCommand(subcommand)}\nexit $LASTEXITCODE\n`;
}

function sonarHookCommand(subcommand: string): string {
  return `sonar hook ${subcommand}`;
}

// ---------------------------------------------------------------------------
// Shared declarative-registry helpers
//
// The Claude and Codex integrations both store their hooks in a JSON document
// shaped like `{ hooks: { <eventType>: HookConfig[] } }` (Claude uses
// `.claude/settings.json`, Codex uses `.codex/hooks.json`). The helpers below
// drive the resource declarations in their `declaration.ts` files; only the
// per-agent config directory differs.
// ---------------------------------------------------------------------------

export const HOOK_TIMEOUT_SEC = 60;
export const HOOKS_DIR = 'hooks';

/**
 * Reject project keys that cannot be safely embedded in hook scripts (command
 * substitution, quotes, spaces, etc.).
 */
export function assertSafeSonarProjectKeyForHookScript(projectKey: string): void {
  if (!PROJECT_KEY_SAFE_PATTERN.test(projectKey)) {
    throw new CommandFailedError(
      `SonarQube project key "${projectKey}" cannot be embedded in a hook script. Use only letters, digits, and _ . : -`,
    );
  }
}

/** Bash idiom to embed `'` inside a single-quoted string: close `'`, add `'`, reopen `'`. */
const BASH_EMBEDDED_SINGLE_QUOTE = String.raw`'\''`;

/** Single-quoted Bash literal: no expansion of $, `, or command substitution. */
export function shellQuoteBash(value: string): string {
  return "'" + value.replaceAll("'", BASH_EMBEDDED_SINGLE_QUOTE) + "'";
}

/**
 * Quote a path for PowerShell's `-File` argument on Windows so it stays a single
 * argument when it contains **spaces**. Double quotes are used because Windows
 * paths cannot contain `"` (so no escaping is needed) and both cmd.exe and
 * PowerShell honor them.
 *
 * The guarantee is space-safety only. It does NOT neutralize shell-level
 * expansion of a path segment literally named e.g. `%TEMP%`: when the agent
 * launches the stored command through cmd.exe, cmd expands `%VAR%` even inside
 * double quotes, and no argument-level quoting (single or double) prevents that.
 * Such directory names are rare, and this mirrors the pre-existing behavior.
 */
export function quoteWindowsHookScriptPath(path: string): string {
  return `"${path}"`;
}

export function hookScriptExtension(): string {
  return process.platform === 'win32' ? '.ps1' : '.sh';
}

/** Absolute path to the platform-specific hook script under `hookConfigRoot` or `<targetRoot>/<configDir>/hooks/`. */
export function resolveAgentHookScriptPath(
  context: IntegrationContext,
  configDir: string,
  scriptPath: string,
): string {
  return join(
    context.hookConfigRoot ?? join(context.targetRoot, configDir),
    HOOKS_DIR,
    `${scriptPath}${hookScriptExtension()}`,
  );
}

function resolveHookCommandPath(context: IntegrationContext, relativePath: string): string {
  if (context.scope === 'global') {
    return join(context.targetRoot, relativePath);
  }
  return relativePath;
}

/**
 * Hook `command` string: `powershell -NoProfile -ExecutionPolicy Bypass -File "<path>"` on
 * Windows, quoted path on Unix. The path is quoted so it stays a single
 * argument when the agent runs the command through a shell, even when the
 * project root or `$HOME` contains spaces or (on Unix) other shell
 * metacharacters (`$`, backticks, apostrophes, globs). Absolute path for global
 * scope; cwd-relative path for legacy project scope.
 */
export function resolveAgentHookCommand(
  context: IntegrationContext,
  configDir: string,
  scriptPath: string,
): string {
  const extension = process.platform === 'win32' ? '.ps1' : '.sh';
  const relativePath = join(configDir, HOOKS_DIR, `${scriptPath}${extension}`);
  const commandPath = context.hookConfigRoot
    ? join(context.hookConfigRoot, HOOKS_DIR, `${scriptPath}${extension}`)
    : resolveHookCommandPath(context, relativePath);

  if (process.platform === 'win32') {
    return `powershell -NoProfile -ExecutionPolicy Bypass -File ${quoteWindowsHookScriptPath(commandPath.replaceAll('\\', '/'))}`;
  }
  return shellQuoteBash(commandPath);
}

export interface AgentHookEntryOptions {
  timeoutSec?: number;
  additionalContextLimit?: number;
}

export function createAgentHookEntry(
  context: IntegrationContext,
  configDir: string,
  eventType: string,
  matcher: string | undefined,
  marker: string,
  scriptPath: string,
  options: AgentHookEntryOptions = {},
): ManagedHookEntry {
  const { timeoutSec = HOOK_TIMEOUT_SEC, additionalContextLimit } = options;

  const hookCommand: HookCommand = {
    type: 'command',
    command: resolveAgentHookCommand(context, configDir, scriptPath),
    timeout: timeoutSec,
  };
  if (additionalContextLimit !== undefined) {
    hookCommand.additionalContextLimit = additionalContextLimit;
  }

  const hookConfig: HookConfig = { hooks: [hookCommand] };
  if (matcher !== undefined) {
    hookConfig.matcher = matcher;
  }

  return { eventType, marker, hookConfig };
}

/**
 * Idempotent upsert: for each managed entry, drop any existing entries owned
 * by its marker (any hook whose command contains the marker) and append the
 * desired entry. Returns a new document; does not mutate the input.
 */
export function upsertAgentHooks(document: unknown, entries: ManagedHookEntry[]): HooksDocument {
  const settings = toHooksDocument(document);
  settings.hooks ??= {};

  for (const entry of entries) {
    const current: unknown = settings.hooks[entry.eventType];
    if (current !== undefined && current !== null && !Array.isArray(current)) {
      throw new CommandFailedError(
        `The "${entry.eventType}" hooks in the agent settings must be a list. Fix or remove that setting, then run sonar integrate again.`,
      );
    }
    const existingEntries = Array.isArray(current) ? (current as HookConfig[]) : [];
    settings.hooks[entry.eventType] = [
      ...existingEntries.filter((hook) => !ownsHookEntry(hook, entry.marker)),
      entry.hookConfig,
    ];
  }

  return settings;
}

/**
 * Remove hook entries whose commands contain any of the given markers.
 * Idempotent inverse of {@link upsertAgentHooks} for the same markers.
 */
export function removeAgentHooks(document: unknown, markers: string[]): HooksDocument {
  const settings = toHooksDocument(document);
  if (!settings.hooks) {
    return settings;
  }

  const hooks: NonNullable<HooksDocument['hooks']> = {};
  for (const [eventType, entries] of Object.entries(settings.hooks) as [string, unknown][]) {
    if (!Array.isArray(entries)) {
      if (entries !== undefined && entries !== null) {
        hooks[eventType] = entries as HookConfig[];
      }
      continue;
    }
    const filtered = (entries as HookConfig[]).filter(
      (hook) => !markers.some((marker) => ownsHookEntry(hook, marker)),
    );
    if (filtered.length > 0) {
      hooks[eventType] = filtered;
    }
  }

  return { ...settings, hooks };
}

function ownsHookEntry(entry: HookConfig | null | undefined, marker: string): boolean {
  return (
    Array.isArray(entry?.hooks) &&
    entry.hooks.some(
      (hook: HookCommand | null | undefined) =>
        typeof hook?.command === 'string' && hook.command.includes(marker),
    )
  );
}

function toHooksDocument(document: unknown): HooksDocument {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return { hooks: {} };
  }

  const settings = document as HooksDocument;
  return {
    ...settings,
    hooks: settings.hooks ? { ...settings.hooks } : {},
  };
}
