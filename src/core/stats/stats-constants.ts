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

import type { StatsAnalyzer, StatsTrigger } from './store.ts';

export const UNIDENTIFIED_AGENT = 'unidentified';

export const VORTEX_ANALYZER = 'sqaa' satisfies StatsAnalyzer;

export const SECRETS_ANALYZER = 'sonar-secrets' satisfies StatsAnalyzer;

export const SCA_ANALYZER = 'sca-scanner-cli' satisfies StatsAnalyzer;

export const HOOKS_TRIGGER = 'hooks' satisfies StatsTrigger;

export const MANUAL_TRIGGER = 'manual' satisfies StatsTrigger;
