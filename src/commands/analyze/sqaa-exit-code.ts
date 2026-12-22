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

/** Exit code when analysis succeeds and issues are found. */
export const EXIT_CODE_ISSUES_FOUND = 51;

export function resolveSqaaCommandExitCode(
  totalIssues: number,
  totalFailures: number,
  hasGlobalError = false,
  serviceFailed = false,
): number {
  if (totalFailures > 0 || hasGlobalError) return 1;
  if (totalIssues > 0) return EXIT_CODE_ISSUES_FOUND;
  return serviceFailed ? 1 : 0;
}

export function applyExitCode(
  totalIssues: number,
  totalFailures: number,
  hasGlobalError = false,
  serviceFailed = false,
): void {
  const exitCode = resolveSqaaCommandExitCode(
    totalIssues,
    totalFailures,
    hasGlobalError,
    serviceFailed,
  );
  if (exitCode !== 0) process.exitCode = exitCode;
}
