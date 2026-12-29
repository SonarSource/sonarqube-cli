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

/**
 * Whether telemetry and error reporting may leave this process.
 *
 * Deliberately separate from consent (`isTelemetryEnabled`): the two are independent, so
 * events can be collected without being transmitted.
 */

export const ENV_TELEMETRY_EGRESS = '__SQ_CLI_TELEMETRY_EGRESS';

export const TELEMETRY_EGRESS_OFF = 'off';

const MAX_PORT = 65_535;
const LOOPBACK_PATTERN = /^(sentry-loopback|telemetry-loopback):(\d{1,5})$/;

export type TelemetryEgress =
  | { kind: 'production' }
  | { kind: 'off' }
  /** Tests only: errors go to a fake Sentry on this machine and telemetry stays off. */
  | { kind: 'sentry-loopback'; port: number }
  /** Tests only: telemetry goes to a fake server on this machine and error reporting stays off. */
  | { kind: 'telemetry-loopback'; port: number };

const PRODUCTION: TelemetryEgress = { kind: 'production' };
const OFF: TelemetryEgress = { kind: 'off' };

/**
 * Unset or empty resolves to production, `sentry-loopback:<port>` or `telemetry-loopback:<port>`
 * to a local fake server; **any** other value resolves to off, so a misspelled or truncated
 * override fails closed instead of transmitting.
 */
export function resolveTelemetryEgress(raw = process.env[ENV_TELEMETRY_EGRESS]): TelemetryEgress {
  const value = raw?.trim() ?? '';
  if (value === '') return PRODUCTION;
  const match = LOOPBACK_PATTERN.exec(value);
  const port = Number(match?.[2]);
  return match && port > 0 && port <= MAX_PORT
    ? { kind: match[1] as 'sentry-loopback' | 'telemetry-loopback', port }
    : OFF;
}
