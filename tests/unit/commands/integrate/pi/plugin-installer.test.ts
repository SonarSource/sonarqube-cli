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

import { describe, expect, it } from 'bun:test';

import { piPluginInstaller } from '@/commands/integrate/pi/plugin-installer.ts';

describe('Pi plugin detection', () => {
  it.each([
    'git:github.com/SonarSource/sonarqube-agent-plugins',
    'https://github.com/SonarSource/sonarqube-agent-plugins.git',
    'git@github.com:SonarSource/sonarqube-agent-plugins',
    'git:github.com/SonarSource/sonarqube-agent-plugins@v2.7.0 (filtered)',
    'https://github.com/SonarSource/sonarqube-agent-plugins.git@v2.7.0',
  ])('recognizes the user package source %s', (source) => {
    expect(piPluginInstaller.status(`User packages:\n  ${source}\n    /cache/package`)).toBe(
      'installed',
    );
  });

  it.each([
    'No packages installed.',
    'User packages:\n  git:github.com/SonarSource/sonarqube-agent-plugins-fork',
    'User packages:\n  git:github.com/OtherOrg/sonarqube-agent-plugins',
    'User packages:\n  npm:other-package\n    /cache/SonarSource/sonarqube-agent-plugins',
    'Project packages:\n  git:github.com/SonarSource/sonarqube-agent-plugins',
    'User packages:\n  npm:other-package\nProject packages:\n  git:github.com/SonarSource/sonarqube-agent-plugins',
  ])('does not count another repository or project-only installation: %s', (output) => {
    expect(piPluginInstaller.status(output)).toBe('missing');
  });

  it('does not assume an unfamiliar response means the package is missing', () => {
    expect(piPluginInstaller.status('Unexpected listing format')).toBe('unknown');
  });
});
