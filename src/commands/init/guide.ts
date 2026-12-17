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

import { basename } from 'node:path';

import { isSonarQubeCloud, type ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { bold, dim } from '@/core/ui/colors.ts';
import type { Console } from '@/core/ui/console.ts';

import type { MonorepoRootOption } from './options.ts';

/** Past this many folders the overview names a count, so the line stays short. */
const MAX_NAMED_FOLDERS = 5;

/** The folder the overview names: its own name, the named folders, or how many there are. */
export function describeSetupTarget(
  projectRoot: string,
  folders: readonly MonorepoRootOption[],
): string {
  if (folders.length < 2) {
    return basename(projectRoot);
  }
  return folders.length <= MAX_NAMED_FOLDERS
    ? folders.map(({ path }) => path).join(', ')
    : `${folders.length} folders`;
}

export interface InitGuideSettings {
  console: Console;
  /** The folder, folders or folder count the run sets up. */
  target: string;
  /** A non-interactive run or a preview prints no guidance. */
  enabled: boolean;
  /** An integration is installed, so coding agents are not a step of this run. */
  agentsSetUp: boolean;
}

/**
 * The orientation an interactive run prints: what the steps are, and each step's answers as they
 * stand. It prints nothing for scripts, so their output stays as it was. It does no I/O: callers
 * pass in what they looked up.
 */
export class InitGuide {
  /** The user answered the connect question, as opposed to a server taken from a project file. */
  private connectionAsked = false;

  constructor(private readonly settings: InitGuideSettings) {}

  /** Callers skip the lookups the guide would print when there is nothing to print. */
  get enabled(): boolean {
    return this.settings.enabled;
  }

  /** Signed in before the run started: the first line says which steps are already done. */
  signedInAlready(auth: ResolvedAuth, login: string | null): void {
    if (!this.settings.enabled) return;
    const done = hasOrganizationStep(auth) ? 'Sign in and organization are' : 'Sign in is';
    this.settings.console.print(
      `Setting up ${this.settings.target}. ${done} already done.${this.agentsNote()}`,
    );
    this.stepLines(auth, login, true);
  }

  /** The user just chose where to connect, so the steps that follow are known. */
  connectionChosen(server: string, asked: boolean): void {
    this.connectionAsked = asked;
    if (!this.settings.enabled) return;
    const steps = [
      'sign in',
      ...(isSonarQubeCloud(server) ? ['organization'] : []),
      'project',
      ...(this.settings.agentsSetUp ? [] : ['coding agents']),
      'analysis',
    ];
    this.settings.console.print(
      `Setting up ${this.settings.target} in ${steps.length} steps: ${steps.join(', ')}.${this.agentsNote()}`,
    );
  }

  /** The sign-in just finished: echo what the user answered. */
  signedIn(auth: ResolvedAuth, login: string | null): void {
    if (this.settings.enabled) this.stepLines(auth, login, false);
  }

  projectHeader(): void {
    if (this.settings.enabled) this.settings.console.text('Project', bold);
  }

  /** `already`: the steps were done before this run, so nothing was asked. */
  private stepLines(auth: ResolvedAuth, login: string | null, already: boolean): void {
    const { console } = this.settings;
    const suffix = already ? ` ${dim('(already)')}` : '';
    console.text('Sign in', bold);
    if (this.connectionAsked && !already) {
      const cloud = auth.connectionType === 'cloud';
      console.discreetSuccess(
        `Where would you like to connect? ${dim(cloud ? 'SonarQube Cloud' : 'SonarQube Server')}`,
      );
      if (!cloud) console.discreetSuccess(`Server URL: ${dim(auth.serverUrl)}`);
    }
    const who = login ? `Signed in as ${login}` : 'Signed in';
    console.discreetSuccess(`${who}${suffix}`);
    if (hasOrganizationStep(auth)) {
      console.text('Organization', bold);
      console.discreetSuccess(`Organization: ${auth.orgKey}${suffix}`);
    }
  }

  private agentsNote(): string {
    return this.settings.agentsSetUp ? ' Coding agents are already set up.' : '';
  }
}

function hasOrganizationStep(auth: ResolvedAuth): boolean {
  return auth.connectionType === 'cloud' && auth.orgKey !== undefined;
}
