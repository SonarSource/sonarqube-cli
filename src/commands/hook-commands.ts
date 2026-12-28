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

import { type Command } from 'commander';

import type { CommandInvocationContext } from '@/core/commands/invocation-context.ts';
import { type SonarCommand } from '@/core/commands/sonar-command.ts';

import { agentPostToolUse } from './hook/agent-post-tool-use.ts';
import { agentPromptSubmit } from './hook/agent-prompt-submit.ts';
import { agentSecretsMasking } from './hook/agent-secrets-masking/index.ts';
import { agentSessionStart } from './hook/agent-session-start';
import { agentStop } from './hook/agent-stop/index.ts';
import { agentTurnStart } from './hook/agent-turn-start.ts';
import { antigravityPreToolUse } from './hook/antigravity-pre-tool-use.ts';
import { claudePostToolUseFailure } from './hook/claude-post-tool-use-failure.ts';
import { claudePreToolUse } from './hook/claude-pre-tool-use.ts';
import { codexPostToolUse } from './hook/codex-post-tool-use.ts';
import { codexPromptSubmit } from './hook/codex-prompt-submit.ts';
import { copilotPreToolUse } from './hook/copilot-pre-tool-use.ts';
import { cursorAfterFileEdit } from './hook/cursor-after-file-edit.ts';
import { cursorPreFileRead } from './hook/cursor-pre-file-read.ts';
import { cursorPreToolUse } from './hook/cursor-pre-tool-use.ts';
import { cursorPromptSubmit } from './hook/cursor-prompt-submit.ts';
import { devinPostToolUse } from './hook/devin-post-tool-use.ts';
import { devinPreToolUse } from './hook/devin-pre-tool-use.ts';
import { devinPromptSubmit } from './hook/devin-prompt-submit.ts';
import { devinSubagentStart } from './hook/devin-subagent-start.ts';
import { gitPreCommit, type GitPreCommitOptions } from './hook/git-pre-commit.ts';
import type { GitPrePushOptions } from './hook/git-pre-push.ts';
import { gitPrePush } from './hook/git-pre-push.ts';
import type { HookCommandResult } from './hook/hook-command-result.ts';
import { opencodeChatMessage } from './hook/opencode-chat-message.ts';
import { opencodePostToolUse } from './hook/opencode-post-tool-use.ts';
import { opencodePreToolUse } from './hook/opencode-pre-tool-use.ts';
import { piChatMessage } from './hook/pi-chat-message.ts';
import { piPostToolUse } from './hook/pi-post-tool-use.ts';
import { piPreToolUse } from './hook/pi-pre-tool-use.ts';

type HandleHookInvocation = <TArgs extends unknown[]>(
  run: (ctx: CommandInvocationContext, ...args: TArgs) => Promise<HookCommandResult>,
) => (ctx: CommandInvocationContext, ...args: TArgs) => Promise<void>;

export function registerHookCommands(
  COMMAND_TREE: SonarCommand,
  handleHookInvocation: HandleHookInvocation,
): void {
  // Hidden callback command — internal handlers for agent and git hooks.
  // Shell hook scripts call `sonar hook <event>` to delegate all business logic to TypeScript.
  const hookCommand = COMMAND_TREE.command('hook', { hidden: true })
    .description('Internal hook handlers for agent and git hooks')
    .enablePositionalOptions()
    .anonymousAction(function (this: Command, _ctx) {
      this.outputHelp();
    });

  hookCommand
    .command('claude-pre-tool-use')
    .description('PreToolUse handler: scan files for secrets before agent reads them')
    .anonymousAction(handleHookInvocation(claudePreToolUse));

  hookCommand
    .command('copilot-pre-tool-use')
    .description(
      'PreToolUse handler for GitHub Copilot CLI: scan files for secrets before agent reads them',
    )
    .anonymousAction((ctx) => copilotPreToolUse(ctx));

  hookCommand
    .command('antigravity-pre-tool-use')
    .description(
      'PreToolUse handler for Antigravity: scan files for secrets before agent reads them',
    )
    .anonymousAction((ctx) => antigravityPreToolUse(ctx));

  hookCommand
    .command('claude-prompt-submit')
    .description('UserPromptSubmit handler: scan prompts for secrets before sending')
    .anonymousAction(handleHookInvocation(agentPromptSubmit));

  hookCommand
    .command('codex-prompt-submit')
    .description('UserPromptSubmit handler for Codex: scan prompts for secrets before sending')
    .anonymousAction(handleHookInvocation(codexPromptSubmit));

  hookCommand
    .command('cursor-prompt-submit')
    .description('Grok Build beforeSubmitPrompt handler: scan prompts for secrets before sending')
    .anonymousAction(handleHookInvocation(cursorPromptSubmit));

  hookCommand
    .command('cursor-after-file-edit')
    .description('Record files edited by Grok Build for Vortex analysis at the end of the turn')
    .anonymousAction(handleHookInvocation(cursorAfterFileEdit));

  hookCommand
    .command('cursor-pre-file-read')
    .description(
      'Grok Build beforeReadFile handler: scan files for secrets before agent reads them',
    )
    .anonymousAction(handleHookInvocation(cursorPreFileRead));

  hookCommand
    .command('cursor-pre-tool-use')
    .description(
      'Grok Build preToolUse handler: scan Read tool targets for secrets before execution',
    )
    .anonymousAction(handleHookInvocation(cursorPreToolUse));

  hookCommand
    .command('opencode-pre-tool-use')
    .description('OpenCode execute.before handler: scan files for secrets before agent reads them')
    .anonymousAction(handleHookInvocation(opencodePreToolUse));

  hookCommand
    .command('opencode-chat-message')
    .description('OpenCode prompt handler: mask secrets in a message before it is sent')
    .anonymousAction(handleHookInvocation(opencodeChatMessage));

  hookCommand
    .command('opencode-post-tool-use')
    .description('OpenCode execute.after handler: run Vortex analysis after agent changes files')
    .anonymousAction(handleHookInvocation(opencodePostToolUse));

  hookCommand
    .command('pi-pre-tool-use')
    .description('Pi tool_call handler: scan files for secrets before agent reads them')
    .anonymousAction(handleHookInvocation(piPreToolUse));

  hookCommand
    .command('pi-chat-message')
    .description('Pi message_end handler: mask secrets in a user message before it is sent')
    .anonymousAction(handleHookInvocation(piChatMessage));

  hookCommand
    .command('pi-post-tool-use')
    .description('Pi tool_result handler: run Vortex analysis after agent edits or writes a file')
    .anonymousAction(handleHookInvocation(piPostToolUse));

  hookCommand
    .command('claude-post-tool-use')
    .description('PostToolUse handler: run Vortex analysis after agent edits or writes a file')
    .option('--project <project>', 'Deprecated; the project key is resolved by discovery') // Accepted and ignored
    .anonymousAction(handleHookInvocation(agentPostToolUse));

  hookCommand
    .command('claude-post-tool-use-failure')
    .description(
      'PostToolUseFailure handler: forward the failed tool call to Vortex context augmentation',
    )
    .anonymousAction((ctx) => claudePostToolUseFailure(ctx));

  hookCommand
    .command('agent-session-start')
    .description('SessionStart/SubagentStart handler: inject Vortex context at agent session start')
    .requiredOption(
      '--agent <agent>',
      'Agent whose hook output envelope to emit (claude|codex|copilot|cursor|devin|pi)',
    )
    .anonymousAction(
      handleHookInvocation((ctx, options: { agent: string }) =>
        agentSessionStart(ctx, options.agent),
      ),
    );

  hookCommand
    .command('agent-secrets-masking')
    .description('Mask secrets in agent prompts or tool output')
    .requiredOption(
      '--agent <agent>',
      'Agent whose hook input and output format to use (codex|copilot)',
    )
    .anonymousAction(
      handleHookInvocation((ctx, options: { agent: string }) =>
        agentSecretsMasking(ctx, options.agent),
      ),
    );

  hookCommand
    .command('agent-stop')
    .description('Run deep Vortex analysis before an agent finishes')
    .requiredOption(
      '--agent <agent>',
      'Agent whose hook input and output format to use (claude|codex|copilot|cursor|devin|opencode|pi)',
    )
    .anonymousAction(
      handleHookInvocation((ctx, options: { agent: string }) => agentStop(ctx, options.agent)),
    );

  hookCommand
    .command('agent-turn-start')
    .description('Record the Git baseline at the start of an agent turn')
    .requiredOption('--agent <agent>', 'Agent whose turn-start input to use (claude)')
    .anonymousAction(
      handleHookInvocation((_ctx, options: { agent: string }) => agentTurnStart(options.agent)),
    );

  hookCommand
    .command('codex-post-tool-use')
    .description(
      'PostToolUse handler for Codex: run Vortex analysis on the git change set after apply_patch',
    )
    .option('--project <project>', 'Deprecated; the project key is resolved by discovery') // Accepted and ignored
    .anonymousAction(handleHookInvocation(codexPostToolUse));

  hookCommand
    .command('devin-post-tool-use')
    .description(
      'PostToolUse handler for Devin: run Vortex analysis after the agent edits or writes a file',
    )
    .anonymousAction(handleHookInvocation(devinPostToolUse));

  hookCommand
    .command('devin-pre-tool-use')
    .description('PreToolUse handler for Devin: scan files for secrets before agent reads them')
    .anonymousAction(handleHookInvocation(devinPreToolUse));

  hookCommand
    .command('devin-prompt-submit')
    .description('UserPromptSubmit handler for Devin: scan prompts for secrets before sending')
    .anonymousAction(handleHookInvocation(devinPromptSubmit));

  hookCommand
    .command('devin-subagent-start')
    .description(
      'PreToolUse handler for Devin: announce Vortex context at the start of a subagent task',
    )
    .anonymousAction(handleHookInvocation(devinSubagentStart));

  hookCommand
    .command('git-pre-commit')
    .description(
      'Git pre-commit handler: scan staged files for secrets, optionally scan dependency manifests for risks',
    )
    .option(
      '-p, --project <project>',
      'Project key for --dependency-risks; auto-detected when omitted',
    )
    .option(
      '--dependency-risks',
      'Also run a dependency-risks scan after the secrets scan (project key auto-detected when -p is omitted)',
    )
    .argument('[files...]', 'Changed files passed by pre-commit (pass_filenames: true)')
    .anonymousAction((ctx, files: string[] | undefined, options: GitPreCommitOptions) =>
      gitPreCommit(options, files ?? [], ctx),
    );

  hookCommand
    .command('git-pre-push')
    .description('Git pre-push handler: scan files in new commits for secrets')
    .option(
      '--remote-name <name>',
      "Remote being pushed to (git's first hook argument); scopes which commits count as already pushed",
    )
    .argument('[files...]', 'Changed files passed by pre-commit (pass_filenames: true)')
    .anonymousAction((ctx, files: string[] | undefined, options: GitPrePushOptions) =>
      gitPrePush(options, files ?? [], ctx),
    );
}
