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

import { type SonarCommand, SonarOption, Stage } from '@/core/commands/sonar-command.ts';

import { derivePassthroughSubcommand, runContextPassthrough } from './context';
import type { IntegrateAgentOptions } from './integrate/_common/types.ts';
import { integrateAntigravity } from './integrate/antigravity';
import { integrateClaude } from './integrate/claude';
import { integrateCodex } from './integrate/codex';
import { integrateCopilot } from './integrate/copilot';
import { integrateCursor } from './integrate/cursor';
import { integrateDevin } from './integrate/devin';
import { integrateGit, type IntegrateGitOptions } from './integrate/git';
import { integrateBare, type IntegrateBareOptions } from './integrate/integrate-bare.ts';
import { integrateOpenCode } from './integrate/opencode';
import { integratePi } from './integrate/pi';

export function registerIntegrationCommands(COMMAND_TREE: SonarCommand): void {
  // Setup SonarQube integration for AI coding agent
  const integrateCommand = COMMAND_TREE.command('integrate')
    .description('Setup SonarQube integration for AI coding agents, git and others')
    .rootHelp({
      category: 'setup',
      summary: 'Set up SonarQube with AI coding agents or Git',
      label: 'integrate [target]',
      targets: true,
    })
    .showUpdateNotification((opts) => !opts.nonInteractive)
    .option('--non-interactive', 'Non-interactive mode (no prompts); requires an explicit agent')
    .enablePositionalOptions()
    .rejectUnknownSubcommands()
    // `--non-interactive` before the agent name (e.g. `integrate --non-interactive claude`) is
    // parsed onto this command, not the subcommand it dispatches to; forward it explicitly so
    // placement doesn't silently fall back to interactive mode.
    .hook('preSubcommand', (thisCommand, subCommand) => {
      if (thisCommand.opts().nonInteractive) {
        subCommand.setOptionValueWithSource('nonInteractive', true, 'cli');
      }
    })
    .authenticatedAction((ctx, options: IntegrateBareOptions) => integrateBare(ctx, options));

  integrateCommand
    .command('git')
    .description(
      'Install a Git pre-commit hook that scans staged files for secrets and dependency risks before each commit, or a Git pre-push hook that scans committed files for secrets before each push.',
    )
    .option(
      '--hook <type>',
      'Hook to install: pre-commit (scan staged files) or pre-push (scan files in unpushed commits)',
    )
    .option('--force', 'Overwrite existing hook if it is not from sonar integrate git')
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .option(
      '--local',
      'Install the hook for this repository only, instead of globally (workaround for setups where a global hook does not fit, e.g. Husky)',
    )
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; the hook is installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate git' })),
    )
    .authenticatedAction((ctx, options: IntegrateGitOptions) => integrateGit(options, ctx));

  integrateCommand
    .command('claude')
    .description(
      'Setup SonarQube integration for Claude Code. This will install secrets scanning hooks, configure Vortex analysis and MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate claude' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateClaude(options, ctx));

  integrateCommand
    .command('copilot')
    .description(
      'Setup SonarQube integration for GitHub Copilot CLI. This will install secrets scanning hooks, configure Vortex analysis and MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate copilot' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateCopilot(options, ctx));

  // `sonar context` — passthrough wrapper for sonar-context-augmentation.
  // Forwards arguments verbatim to the locally-installed CAG binary; install via
  // `sonar integrate claude` or `sonar integrate copilot`.
  COMMAND_TREE.command('context')
    .description('Augment AI agents with context from your codebase')
    .rootHelp({
      category: 'guide',
      summary: 'Give agents codebase context',
      requiresVortex: true,
      label: 'context [action] [args...]',
    })
    .argument('[action]', 'Action forwarded to sonar-context-augmentation')
    .argument('[args...]', 'Additional arguments forwarded to sonar-context-augmentation')
    .helpOption(false)
    .passThroughOptions()
    .allowUnknownOption()
    .anonymousAction(function (
      this: SonarCommand,
      _ctx,
      action: string | undefined,
      args: string[],
    ) {
      this.setPassthroughSubcommand(derivePassthroughSubcommand(action, args));
      return runContextPassthrough(action, args, { ctx: _ctx });
    });

  integrateCommand
    .command('codex')
    .description(
      'Setup SonarQube integration for Codex. This will install secrets scanning hooks, configure Vortex analysis and MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate codex' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateCodex(options, ctx));

  integrateCommand
    .command('antigravity')
    .description(
      'Setup SonarQube integration for Antigravity. Installs secrets scanning hooks, prompt-secrets instructions, and Vortex Context.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(
        Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate antigravity' }),
      ),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) =>
      integrateAntigravity(options, ctx),
    );

  const registerGrokBuildIntegrate = (name: string, opts?: { hidden?: boolean }) =>
    integrateCommand
      .command(name, opts)
      .description(
        "Setup SonarQube integration for Grok Build. This will configure the SonarQube MCP Server, install secrets scanning hooks, and configure Vortex analysis. Note: Grok Build's cloud/background agents only pick up project-level hooks, not global ones.",
      )
      .option('--non-interactive', 'Non-interactive mode (no prompts)')
      .addOption(
        new SonarOption(
          '-g, --global',
          'Backwards compatibility; integrations are installed globally by default',
        ).stage(
          Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate grok-build' }),
        ),
      )
      .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateCursor(options, ctx));

  registerGrokBuildIntegrate('grok-build');
  registerGrokBuildIntegrate('cursor', { hidden: true }).stage(
    Stage.Deprecated({ sinceVersion: '1.15.0', replacement: 'sonar integrate grok-build' }),
  );

  integrateCommand
    .command('opencode')
    .description(
      'Setup SonarQube integration for OpenCode. This will install secrets scanning hooks, configure Vortex analysis and MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate opencode' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateOpenCode(options, ctx));

  integrateCommand
    .command('devin')
    .description(
      'Setup SonarQube integration for Devin. This will install secrets scanning hooks, configure Vortex analysis and MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate devin' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integrateDevin(options, ctx));

  integrateCommand
    .command('pi')
    .description(
      'Setup SonarQube integration for Pi. This will install secrets scanning hooks, configure Vortex analysis and the SonarQube MCP Server.',
    )
    .option('--non-interactive', 'Non-interactive mode (no prompts)')
    .addOption(
      new SonarOption(
        '-g, --global',
        'Backwards compatibility; integrations are installed globally by default',
      ).stage(Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate pi' })),
    )
    .authenticatedAction((ctx, options: IntegrateAgentOptions) => integratePi(options, ctx));
}
