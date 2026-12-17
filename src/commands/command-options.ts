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

import { SonarOption } from '@/core/commands/sonar-command.ts';
import type { UpdateNotificationCondition } from '@/core/update/notification.ts';

/** Declares the `--format <format>` option shared by every data-returning command. */
export function formatOption(choices: readonly string[], defaultValue: string): SonarOption {
  return new SonarOption('--format <format>', 'Output format')
    .choices(choices)
    .default(defaultValue);
}

export const projectKeyExtraHelp = `
Instead of providing an explicit --project, run 'sonar link <projectKey>' to link one to this repository.
`;

export const dependencyRisksExtraHelp = `
Dependency manifest files (e.g. package-lock.json, pom.xml) will be uploaded to SonarQube for analysis.
Learn more: https://docs.sonarsource.com/sonarqube-server/advanced-security/analyzing-projects-for-dependencies#supported-languages-and-package-managers
${projectKeyExtraHelp}`;

/**
 * Condition for commands with a `--format` option: only notify for `table`,
 * since JSON (and other machine-readable formats) stdout must stay pure.
 */
export const isTableFormatOption: UpdateNotificationCondition = (opts) => {
  const format = typeof opts.format === 'string' ? opts.format : 'json';
  return format.toLowerCase() === 'table';
};
