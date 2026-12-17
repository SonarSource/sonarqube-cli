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
import { InvalidArgumentError } from 'commander';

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
import type { Severity } from '@/commands/analyze/severity.ts';
import { SEVERITIES } from '@/commands/analyze/severity.ts';
import { type SonarCommand, SonarOption, Stage } from '@/core/commands/sonar-command.ts';

import { A3S_ALLOW_LOCAL_CONTEXT_FLAG, runA3sAnalyze } from './analyze/a3s-analyze.ts';
import { analyzeAll, type AnalyzeAllOptions } from './analyze/analyze-all.ts';
import {
  analyzeContainer,
  type AnalyzeContainerOptions,
  CONTAINER_SCAN_FORMATS,
} from './analyze/container.ts';
import {
  CONTAINER_SCAN_ENGINES,
  CONTAINER_SCAN_SEVERITIES,
  type ContainerScanSeverity,
  DEFAULT_CONTAINER_FAIL_ON,
  DEFAULT_CONTAINER_TIMEOUT_SECS,
} from './analyze/container-scanner-runner.ts';
import {
  analyzeDependencyRisks,
  type AnalyzeDependencyRisksOptions,
  VALID_FORMATS as DEPENDENCY_RISKS_FORMATS,
} from './analyze/dependency-risks.ts';
import { analyzeSecrets, type AnalyzeSecretsOptions } from './analyze/secrets.ts';
import { collectExcludeOption } from './analyze/secrets-scan-args.ts';
import {
  analyzeSqaa,
  type AnalyzeSqaaOptions,
  type AnalyzeSqaaRunOptions,
  VALID_FORMATS as SQAA_FORMATS,
} from './analyze/sqaa.ts';
import {
  SQAA_ANALYZE_AGENTIC_CALLER_COMMAND,
  SQAA_VERIFY_CALLER_COMMAND,
} from './analyze/sqaa-analysis-telemetry.ts';
import { SQAA_DEPTH_CHOICES } from './analyze/sqaa-depth.ts';
import { collectSqaaFileOption } from './analyze/sqaa-file-arg.ts';
import { dependencyRisksExtraHelp, formatOption, isTableFormatOption } from './command-options.ts';

export function registerAnalysisCommands(COMMAND_TREE: SonarCommand): void {
  // Analyze code for quality and security issues
  const analyze = COMMAND_TREE.command('analyze')
    .description('Analyze code for quality and security issues')
    .rootHelp({
      category: 'verify',
      summary: 'Run secrets scan and Vortex analysis',
      expandSubcommands: true,
    })
    .showUpdateNotification()
    .enablePositionalOptions()
    .rejectUnknownSubcommands();

  analyze
    .command('secrets')
    .description('Scan files or stdin for hardcoded secrets')
    .rootHelp({ summary: 'Find hardcoded secrets' })
    .argument('[paths...]', 'File or directory paths to scan for secrets')
    .option('--stdin', 'Read from standard input instead of paths')
    .option(
      '--exclude <path>',
      'File or directory to skip (repeatable; exact path or directory prefix, no wildcards). Overrides the secrets.exclude config key',
      collectExcludeOption,
    )
    .addOption(
      new SonarOption(
        '--dangerous-show-secrets',
        'Ask sonar-secrets to report the raw value of each secret',
      ).hideHelp(),
    )
    .addOption(
      new SonarOption(
        '--show-skipped-files',
        'Ask sonar-secrets to list the files it skipped as test files',
      ).hideHelp(),
    )
    .authenticatedAction((ctx, paths: string[], options: AnalyzeSecretsOptions) =>
      analyzeSecrets(
        {
          paths: Array.isArray(paths) ? paths : [],
          stdin: options.stdin,
          exclude: options.exclude,
          dangerousShowSecrets: options.dangerousShowSecrets,
          showSkippedFiles: options.showSkippedFiles,
        },
        ctx,
      ),
    );

  // Shared option set for `analyze agentic` and `verify`.
  const sqaaFormatOption = formatOption(SQAA_FORMATS, 'text');

  const sqaaDepthOption = new SonarOption(
    '--depth <depth>',
    'Analysis depth: STANDARD (fast) or DEEP (cross-file). Default: STANDARD for one --file; DEEP otherwise.',
  ).choices(SQAA_DEPTH_CHOICES);

  // Options shared between the bare `analyze` command and its `agentic` subcommand.
  // `--branch` is intentionally excluded from the bare command.
  function applyBaseAgenticOptions(cmd: SonarCommand): SonarCommand {
    return cmd
      .option(
        '--file <path>',
        'Analyze specific file(s) instead of the git change set (repeatable)',
        collectSqaaFileOption,
      )
      .option('--staged', 'Analyze staged files only (git diff --cached)')
      .option('--base <ref>', 'Analyze files changed vs a branch or ref (e.g. main)')
      .option('-p, --project <project>', 'SonarQube project key (overrides auto-detected project)')
      .option('--force', 'Skip the large change set confirmation prompt')
      .addOption(sqaaDepthOption)
      .addOption(sqaaFormatOption);
  }

  function applySqaaOptions(
    cmd: SonarCommand,
    runOptions: AnalyzeSqaaRunOptions = {},
    allowLocalContext = false,
  ): SonarCommand {
    return applyBaseAgenticOptions(cmd)
      .option('--branch <branch>', 'Branch name for analysis context')
      .authenticatedAction(async (ctx, options: AnalyzeSqaaOptions) => {
        if (allowLocalContext && (await ctx.isFeatureFlagEnabled(A3S_ALLOW_LOCAL_CONTEXT_FLAG))) {
          return runA3sAnalyze(options, ctx);
        }
        return analyzeSqaa(options, ctx, runOptions);
      });
  }

  // Default action for `sonar analyze` (no subcommand): run all analyses (secrets + agentic).
  applyBaseAgenticOptions(analyze).authenticatedAction((ctx, options: AnalyzeAllOptions) =>
    analyzeAll(options, ctx),
  );

  const dependencyRisksFormatOption = formatOption(DEPENDENCY_RISKS_FORMATS, 'table');

  const dependencyRisksStatusFilterOption = new SonarOption(
    '--statuses <statuses>',
    'Filter issues by status\n' +
      '\n' +
      '  Raw:       new | open | confirm | accept | safe | fixed\n' +
      '  Presets:   active | to_fix | all\n' +
      '    active:  new, open, confirm\n' +
      '    to_fix:  new, open, confirm, accept\n' +
      '    all:     new, open, confirm, accept, safe, fixed\n' +
      '\n' +
      'Presets and raw statuses can be combined; the resulting set is the union.\n' +
      '\n' +
      'Examples:\n' +
      '    --statuses active\n' +
      '    --statuses new,confirm\n' +
      '    --statuses active,safe\n',
  ).default('active');

  const dependencyRisksMinSeverityOption = new SonarOption(
    '--min-severity <severity>',
    `Minimum severity level to include. Allowed values: ${SEVERITIES.join(', ')} (default: all severities)`,
  ).argParser((v) => {
    const upper = v.toUpperCase();
    if (!SEVERITIES.includes(upper as Severity)) {
      throw new InvalidArgumentError(`Allowed choices are ${SEVERITIES.join(', ')}.`);
    }
    return upper;
  });

  analyze
    .command('container')
    .description('Analyze a local container image with SonarQube Cloud Advanced Security')
    .rootHelp({ summary: 'Scan a local container image', cloudOnly: true })
    .argument(
      '<image>',
      'Docker or Podman image reference, Docker or OCI .tar archive, or OCI layout directory',
    )
    .addOption(
      new SonarOption('--container-engine <engine>', 'Engine to export a local image from').choices(
        CONTAINER_SCAN_ENGINES,
      ),
    )
    .option('--registry <host>', 'Override the image registry')
    .option('--repository <path>', 'Override the image repository')
    .option('--tag <tag>', 'Override the image tag')
    .addOption(
      new SonarOption('--timeout-secs <seconds>', 'Timeout in seconds per scanner operation')
        .argParser((value) => {
          const seconds = Number(value);
          if (!/^\d+$/.test(value) || !Number.isSafeInteger(seconds) || seconds < 1) {
            throw new InvalidArgumentError('Expected a positive integer.');
          }
          return seconds;
        })
        .default(DEFAULT_CONTAINER_TIMEOUT_SECS),
    )
    .addOption(
      new SonarOption(
        '--fail-on <severity>',
        'Fail when a finding reaches this severity (case-insensitive). Use none to disable the threshold',
      )
        .choices(CONTAINER_SCAN_SEVERITIES)
        .argParser((value) => {
          const severity = value.toLowerCase();
          if (!CONTAINER_SCAN_SEVERITIES.includes(severity as ContainerScanSeverity)) {
            throw new InvalidArgumentError(
              `Allowed choices are ${CONTAINER_SCAN_SEVERITIES.join(', ')}.`,
            );
          }
          return severity;
        })
        .default(DEFAULT_CONTAINER_FAIL_ON),
    )
    .addOption(formatOption(CONTAINER_SCAN_FORMATS, 'json'))
    .showUpdateNotification(isTableFormatOption)
    .addHelpText(
      'after',
      [
        '',
        'Examples:',
        '  $ sonar analyze container my-app:1.4.0',
        '  $ sonar analyze container my-app:1.4.0 --format table',
        '  $ sonar analyze container my-app:1.4.0 --container-engine podman',
        '  $ sonar analyze container ./my-image.tar --tag 1.4.0 --fail-on medium > container-scan.json',
      ].join('\n'),
    )
    .authenticatedAction((ctx, image: string, options: AnalyzeContainerOptions) =>
      analyzeContainer(image, options, ctx),
    );

  analyze
    .command('dependency-risks')
    .rootHelp({ summary: 'Find dependency risks and license violations' })
    .description('Analyze project dependencies for security and license risks')
    .option('-p, --project <project>', 'Project key (auto-detected when omitted)')
    .addOption(dependencyRisksFormatOption)
    .addOption(dependencyRisksStatusFilterOption)
    .addOption(dependencyRisksMinSeverityOption)
    .addHelpText('after', dependencyRisksExtraHelp)
    .authenticatedAction((ctx, options: AnalyzeDependencyRisksOptions) =>
      analyzeDependencyRisks(options, ctx),
    );

  applySqaaOptions(
    analyze
      .command('agentic')
      .description('Run server-side Vortex analysis. Limitations apply')
      .rootHelp({ summary: 'Run server-side analysis', requiresVortex: true }),
    { telemetryCallerCommand: SQAA_ANALYZE_AGENTIC_CALLER_COMMAND },
    true,
  );

  // Hidden compatibility alias for `sonar analyze`.
  applySqaaOptions(
    COMMAND_TREE.command('verify', { hidden: true })
      .description('Run server-side Vortex analysis')
      .stage(Stage.Deprecated({ sinceVersion: '0.14', replacement: 'sonar analyze' })),
    { telemetryCallerCommand: SQAA_VERIFY_CALLER_COMMAND },
  );
}
