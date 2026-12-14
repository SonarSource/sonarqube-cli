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

import { pluralize } from './dependency-risk-helpers/pluralize.ts';

export const RISK_TABLE_WIDTH = 80;
export const RISK_TABLE_DIVIDER = '═'.repeat(RISK_TABLE_WIDTH);
export const LINE_INDENT = '  ';
const SEVERITY_WIDTH = 9;
const STATUS_WIDTH = 8;

export function formatRiskPackageHeader(name: string, count: number): string {
  const label = `── ${name} (${count} ${pluralize(count, 'risk')}) `;
  return label + '─'.repeat(Math.max(1, RISK_TABLE_WIDTH - Bun.stringWidth(label)));
}

export function formatRiskRow(severity: string, body: string, status?: string): string {
  const padding = ' '.repeat(Math.max(0, SEVERITY_WIDTH - Bun.stringWidth(severity)));
  const statusColumn = status === undefined ? '' : `${status.padEnd(STATUS_WIDTH)} `;
  return `${LINE_INDENT}${severity}${padding} ${statusColumn}${body}`;
}
