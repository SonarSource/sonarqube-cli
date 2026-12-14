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

import { homedir } from 'node:os';
import { join } from 'node:path';

import { InvalidArgumentError } from 'commander';

import { parseInteger } from '@/core/commands/params.ts';
import { type SonarCommand, SonarOption, Stage } from '@/core/commands/sonar-command.ts';
import { removeTextSnippet } from '@/core/framework/resources/text-snippet.ts';
import { findGitRoot } from '@/core/host/git/discover.ts';

import { sonarBeginMarker, sonarEndMarker } from '../integrate/_common/instructions-templates.ts';
import { ECOSYSTEMS } from './_common/architecture-api.ts';
import { type CurrentReadOptions, parseDependencyPageNumber } from './_common/dependency-query.ts';
import {
  FINDING_CATEGORIES,
  FINDING_TYPES,
  parseFindingPageIndex,
  parseFindingPageSize,
} from './_common/findings.ts';
import { DEFAULT_MAX_NODES } from './_common/graph.ts';
import { type ArchitectureReadOptions, TEXT_FORMATS } from './_common/read-options.ts';
import { getCurrent } from './current/get/index.ts';
import { getSummary } from './current/get/summary.ts';
import {
  type DirectivesReadOptions,
  getDirectives as getArchitectureDirectives,
} from './directives/get/index.ts';
import { setProjectDirectives } from './directives/set/index.ts';
import { type FindingsReadOptions, getFindings } from './findings/get/index.ts';
import { getIntended } from './intended/get/index.ts';
import { type SetFileOptions, setIntended } from './intended/set/index.ts';
import { warnLegacyArchitectureSkills } from './legacy-skill.ts';

function singleValue(option: SonarOption): SonarOption {
  const parseValue = option.parseArg;

  return option.argParser((value, previous: unknown) => {
    if (previous !== undefined) {
      throw new InvalidArgumentError(`${option.long} can only be specified once.`);
    }

    parseValue?.(value, previous);
    return value;
  });
}

export function registerArchitectureCommands(parent: SonarCommand): void {
  const architecture = parent
    .command('architecture')
    .alias('arch')
    .description('Read and set the architecture of a project')
    .rootHelp({
      category: 'guide',
      summary: "Read and set a project's architecture",
    });

  const currentArchitecture = architecture
    .command('current')
    .description('Read the current architecture');
  const intendedArchitecture = architecture
    .command('intended')
    .description('Read and set the intended architecture');
  const languageOption = (): SonarOption =>
    new SonarOption('--language <language>', 'Only this language (default: all)').choices(
      ECOSYSTEMS,
    );
  const textFormatOption = (): SonarOption =>
    new SonarOption(
      '--format <format>',
      'Output format (default: text on a terminal, toon otherwise)',
    ).choices(TEXT_FORMATS);
  currentArchitecture
    .command('get')
    .description(
      `Current architecture or finding counts with --summary; graphs show at most ${DEFAULT_MAX_NODES} nodes, 20 dependencies and 5 feedback pairs across languages`,
    )
    .option('-p, --project <project>', 'Project key')
    .option('--summary', 'Finding counts and available coverage per language, instead of the graph')
    .option('--component <key>', 'Node key to start below, from a previous current get')
    .option('--depth <n>', 'Levels below the start node (default 1)', parseInteger)
    .option('--from <key>', 'Dependency source key, including descendants; requires --to')
    .option('--to <key>', 'Dependency destination key, including descendants; requires --from')
    .option(
      '--page <n>',
      'Dependency page (default 1; requires --from/--to)',
      parseDependencyPageNumber,
    )
    .option(
      '--page-size <n>',
      'Dependencies per page (default/maximum 20)',
      parseDependencyPageNumber,
    )
    .addOption(languageOption())
    .addOption(textFormatOption())
    .authenticatedAction((ctx, options: CurrentReadOptions) =>
      options.summary ? getSummary(options, ctx) : getCurrent(options, ctx),
    );
  intendedArchitecture
    .command('get')
    .description(
      'Intended architecture; full JSON can be saved with intended set, --component/--depth give partial views, --language exports are CLI-only and cannot be passed to MCP architecture_set',
    )
    .option('-p, --project <project>', 'Project key')
    .option('--component <key>', 'Group key to start below, e.g. Domain/Billing')
    .option('--depth <n>', 'Levels of groups below the start group (default: all)', parseInteger)
    .addOption(languageOption())
    .addOption(textFormatOption())
    .authenticatedAction((ctx, options: ArchitectureReadOptions) => getIntended(options, ctx));

  intendedArchitecture
    .command('set')
    .description(
      'Replace the intended architecture with a file shaped like the output of intended get --format json',
    )
    .requiredOption('--file <file>', 'Intended architecture JSON file')
    .option('--dry-run', 'Validate and show the changes, removals first, without writing')
    .option('-p, --project <project>', 'Project key')
    .authenticatedAction((ctx, options: SetFileOptions) => setIntended(options, ctx));

  const directives = architecture
    .command('directives')
    .rootHelp({ hidden: true })
    .description('Read, create, update and delete project directives');
  directives
    .command('get')
    .description('Read a directive by id or list a page of visible project directives')
    .option('--id <id>', 'Directive UUID; cannot be combined with pagination')
    .option('-p, --project <project>', 'Project key')
    .addOption(textFormatOption())
    .option('--page <n>', 'Page number (default 1)', parseInteger)
    .option('--page-size <n>', 'Items per page (default 50, maximum 1000)', parseInteger)
    .authenticatedAction((ctx, options: DirectivesReadOptions) =>
      getArchitectureDirectives(options, ctx),
    );
  directives
    .command('set')
    .description('Create, update or delete explicit project directives')
    .requiredOption('--file <file>', 'JSON object with create, update and delete arrays')
    .option('--dry-run', 'Preview changes without writing')
    .option('-p, --project <project>', 'Project key')
    .addHelpText(
      'after',
      '\nCreation skips existing directives. Updates retain unspecified fields. Deletion requires an explicit ID; omissions never delete entries.',
    )
    .authenticatedAction((ctx, options: SetFileOptions) => setProjectDirectives(options, ctx));

  const findings = architecture
    .command('findings')
    .rootHelp({ hidden: true })
    .description('Read architecture deviations, flaws and smells');
  findings
    .command('get')
    .description('List findings with their details from the latest main-branch analysis')
    .option('-p, --project <project>', 'Project key')
    .addOption(
      singleValue(
        new SonarOption('--category <category>', 'Only this category').choices(FINDING_CATEGORIES),
      ),
    )
    .addOption(
      singleValue(
        new SonarOption('--type <type>', 'Only this finding type').choices(FINDING_TYPES),
      ),
    )
    .addOption(singleValue(languageOption()))
    .addOption(textFormatOption())
    .option('--page <n>', 'Page number (default 1)', parseFindingPageIndex)
    .option(
      '--page-size <n>',
      'Items per page (default 50, 0 counts only, maximum 1000)',
      parseFindingPageSize,
    )
    .authenticatedAction((ctx, options: FindingsReadOptions) => getFindings(options, ctx));

  architecture
    .command('install-skill')
    .rootHelp({ hidden: true })
    .stage(Stage.Deprecated({ sinceVersion: '1.14.0', replacement: 'sonar integrate <agent>' }))
    .description('Show how to get the architecture skill from the SonarQube plugin')
    .addOption(new SonarOption('--global').hideHelp())
    .addOption(new SonarOption('--force').hideHelp())
    .anonymousAction(async (ctx, { global }: { global?: boolean }) => {
      ctx.console.print(
        'The sonar-architecture skill is now part of the SonarQube plugin. ' +
          'Install or update the plugin in your agent. ' +
          'Run sonar integrate <agent> to set up the integration. ' +
          'See https://github.com/SonarSource/sonarqube-agent-plugins#readme.',
      );
      const legacySkillRoots = [homedir()];
      if (!global) {
        const cwd = process.cwd();
        const { gitRoot, isGit } = findGitRoot(cwd);
        const root = isGit ? gitRoot : cwd;
        legacySkillRoots.push(root);
        const marker = 'sonarqube-architecture-coding';
        await Promise.all(
          ['CLAUDE.md', 'AGENTS.md'].map((file) =>
            removeTextSnippet(
              join(root, file),
              sonarBeginMarker(marker),
              sonarEndMarker(marker),
            ).catch((error: unknown) => {
              const reason = error instanceof Error ? error.message : String(error);
              ctx.console.warn(
                `Could not clean up legacy architecture instructions in '${file}': ${reason}. Remove the '${marker}' block manually if present.`,
              );
            }),
          ),
        );
      }
      await warnLegacyArchitectureSkills(ctx.console, legacySkillRoots);
    });
}
