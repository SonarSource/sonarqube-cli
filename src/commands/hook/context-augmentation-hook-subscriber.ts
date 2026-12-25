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

// CAG owns a richer response shape than additionalContext, so it's forwarded untouched.

import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import logger from '@/core/observability/logger.ts';

import { runContextCapture, runContextPassthrough } from '../context/index.ts';
import type {
  ClaudePostToolUseResult,
  ClaudePostToolUseSubscriber,
} from './claude-hook-dispatch.ts';

export const CONTEXT_AUGMENTATION_TOOL_MATCHER = 'Bash|PowerShell|Monitor|Read';

const CONTEXT_AUGMENTATION_TOOL_NAMES = new Set(CONTEXT_AUGMENTATION_TOOL_MATCHER.split('|'));

// SQAA owns the Edit|Write hook entry. Learned context rides it, merged with SQAA's context.
const LEARNED_CONTEXT_TOOL_NAMES = new Set(['Edit', 'Write']);

const TRUTHY = new Set(['true', '1', 'yes', 'on']);

/** The learned-context pilot opt-in the engine also checks, so other users spawn nothing extra per edit. */
export function learnedContextPilotEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUTHY.has((env.KNOWLEDGE_PILOT_ENABLED ?? '').trim().toLowerCase());
}

export function matchesContextAugmentationTool(toolName: string): boolean {
  return (
    CONTEXT_AUGMENTATION_TOOL_NAMES.has(toolName) ||
    (LEARNED_CONTEXT_TOOL_NAMES.has(toolName) && learnedContextPilotEnabled())
  );
}

/** The engine's PostToolUse `additionalContext`, or none when it printed nothing usable. */
export function additionalContextFrom(stdout: string): ClaudePostToolUseResult {
  try {
    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { additionalContext?: unknown };
    };
    const context = parsed.hookSpecificOutput?.additionalContext;
    return typeof context === 'string' && context.trim().length > 0
      ? { decision: 'context', additionalContext: context }
      : { decision: 'none' };
  } catch {
    return { decision: 'none' };
  }
}

export function createContextAugmentationPostToolUseSubscriber(
  ctx: CommandInvocationContext,
): ClaudePostToolUseSubscriber {
  return {
    id: 'context-augmentation',
    matches: matchesContextAugmentationTool,
    handle: async (payload, rawStdin) => {
      try {
        if (LEARNED_CONTEXT_TOOL_NAMES.has(payload.tool_name ?? '')) {
          const stdout = await runContextCapture('__hook', ['Claude'], {
            stdinPayload: rawStdin,
            ctx,
          });
          return additionalContextFrom(stdout);
        }
        await runContextPassthrough('__hook', ['Claude'], { stdinPayload: rawStdin, ctx });
        return { decision: 'handled' };
      } catch (err) {
        logger.warn(`Vortex Context augmentation skipped: ${(err as Error).message}`);
        return { decision: 'none' };
      }
    },
  };
}
