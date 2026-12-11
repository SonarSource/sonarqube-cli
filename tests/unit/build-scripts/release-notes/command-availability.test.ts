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

import { createCliRuntime } from '@/core/commands/cli-runtime.ts';
import { SonarCommand, SonarOption, Stage } from '@/core/commands/sonar-command.ts';

import {
  type CommandAvailability,
  formatAvailabilityEvidence,
  parseCommandsJsonSnapshot,
  snapshotCommandTree,
  snapshotCurrentCommandTree,
} from '../../../../build-scripts/release-notes/command-availability.ts';
import { FakeConsole } from '../../../_common/fake-console.ts';

function buildFixtureRoot(): SonarCommand {
  const console = new FakeConsole();
  const runtime = createCliRuntime({
    console,
    isAlphaEnabled: true,
    isPrivateBetaEnabled: () => true,
  });
  const root = new SonarCommand({ console, runtime }).name('sonar');

  const analyze = root.command('analyze').description('Analyze code');
  analyze
    .command('container')
    .description('Analyze a local container image with SonarQube Cloud Advanced Security')
    .rootHelp({ cloudOnly: true })
    .addOption(new SonarOption('--fail-on <severity>', 'Fail threshold'));

  const integrate = root.command('integrate').description('Integrate with tools');
  integrate
    .command('git')
    .description('Install git hooks')
    .addOption(
      new SonarOption('-g, --global', 'Deprecated global flag').stage(
        Stage.Deprecated({ sinceVersion: '1.9.0', replacement: 'sonar integrate git' }),
      ),
    );

  root
    .command('init')
    .description('Set up project')
    .stage(Stage.Beta())
    .addOption(new SonarOption('--create', 'Alpha create option').stage(Stage.Alpha))
    .addOption(
      new SonarOption('--secret-beta', 'Private beta option').stage(
        Stage.Beta('private-init-flag'),
      ),
    );

  root
    .command('experimental')
    .description('Gated beta command')
    .stage(Stage.Beta('private-cmd-flag'))
    .command('sub')
    .description('Inherits private beta');

  root
    .command('admin')
    .description('Internal admin commands')
    .stage(Stage.Alpha)
    .command('onboard-ci')
    .description('Inherits alpha');

  root.command('hook', { hidden: true }).description('Internal callback');

  return root;
}

describe('snapshotCommandTree()', () => {
  it('preserves parent hierarchy, option-level stages, qualifiers, and inherited private visibility', () => {
    const snapshot = snapshotCommandTree(buildFixtureRoot());
    const byName = new Map(snapshot.map((entry) => [entry.fullName, entry]));

    expect(byName.has('sonar hook')).toBe(false);

    const container = byName.get('sonar analyze container');
    expect(container).toMatchObject({
      stage: 'stable',
      visibility: 'public',
      cloudOnly: true,
      description: 'Analyze a local container image with SonarQube Cloud Advanced Security',
    });

    const integrateGit = byName.get('sonar integrate git');
    expect(integrateGit?.stage).toBe('stable');
    expect(integrateGit?.visibility).toBe('public');
    expect(integrateGit?.options).toEqual([
      {
        flag: '--global',
        stage: 'deprecated',
        visibility: 'public',
        deprecation: { sinceVersion: '1.9.0', replacement: 'sonar integrate git' },
      },
    ]);

    const init = byName.get('sonar init');
    expect(init?.stage).toBe('beta');
    expect(init?.visibility).toBe('public');
    expect(init?.options).toEqual([
      { flag: '--create', stage: 'alpha', visibility: 'alpha' },
      {
        flag: '--secret-beta',
        stage: 'beta',
        visibility: 'private-beta',
        betaFlagKey: 'private-init-flag',
      },
    ]);

    expect(byName.get('sonar experimental')?.visibility).toBe('private-beta');
    expect(byName.get('sonar experimental sub')?.visibility).toBe('private-beta');
    expect(byName.get('sonar admin')?.visibility).toBe('alpha');
    expect(byName.get('sonar admin onboard-ci')?.visibility).toBe('alpha');
  });
});

describe('snapshotCurrentCommandTree()', () => {
  it('reads accurate metadata from the real CLI command tree', () => {
    const snapshot = snapshotCurrentCommandTree();
    const byName = new Map(snapshot.map((entry) => [entry.fullName, entry]));

    const container = byName.get('sonar analyze container');
    expect(container?.visibility).toBe('public');
    expect(container?.cloudOnly).toBe(true);
    expect(container?.description).toContain('SonarQube Cloud Advanced Security');

    // `sonar integrate codex` must stay under `sonar integrate`, not `sonar context`.
    expect(byName.get('sonar integrate codex')?.stage).toBe('stable');
    expect(byName.has('sonar context codex')).toBe(false);

    // Deprecated `-g, --global` belongs to the option, not `sonar integrate git`.
    const integrateGit = byName.get('sonar integrate git');
    expect(integrateGit?.stage).toBe('stable');
    expect(integrateGit?.options.find((opt) => opt.flag === '--global')?.stage).toBe('deprecated');

    // Alpha subtree propagates to children.
    expect(byName.get('sonar admin')?.visibility).toBe('alpha');
    expect(byName.get('sonar admin onboard-ci')?.visibility).toBe('alpha');
  });
});

describe('parseCommandsJsonSnapshot() & formatAvailabilityEvidence()', () => {
  it('computes public additions, promotions, removals, and excludes Alpha removals', () => {
    const previousJson = JSON.stringify({
      version: '1.13.1',
      commands: [
        { fullName: 'sonar', isRoot: true, stage: 'stable', description: 'CLI', options: [] },
        {
          fullName: 'sonar system status',
          isRoot: false,
          stage: 'stable',
          description: 'Show status',
          options: [
            {
              long: '--json',
              flags: '--json',
              stage: 'deprecated',
              deprecation: { sinceVersion: '1.9', replacement: '--format json' },
            },
          ],
        },
        {
          fullName: 'sonar architecture install-skill',
          isRoot: false,
          stage: 'beta',
          description: 'Install skill',
          options: [],
        },
      ],
    });
    const parsed = parseCommandsJsonSnapshot(previousJson);
    expect(parsed?.version).toBe('1.13.1');

    const current: CommandAvailability[] = [
      {
        fullName: 'sonar analyze container',
        description: 'Analyze a local container image with SonarQube Cloud Advanced Security',
        stage: 'stable',
        visibility: 'public',
        cloudOnly: true,
        requiresVortex: false,
        options: [],
      },
      {
        fullName: 'sonar stats',
        description: 'Show what the CLI caught',
        stage: 'beta',
        visibility: 'public',
        cloudOnly: false,
        requiresVortex: false,
        options: [{ flag: '--full', stage: 'stable', visibility: 'public' }],
      },
      {
        fullName: 'sonar system status',
        description: 'Show status',
        stage: 'stable',
        visibility: 'public',
        cloudOnly: false,
        requiresVortex: false,
        options: [{ flag: '--format', stage: 'stable', visibility: 'public' }],
      },
      {
        fullName: 'sonar architecture install-skill',
        description: 'Install skill',
        stage: 'deprecated',
        visibility: 'public',
        cloudOnly: false,
        requiresVortex: false,
        deprecation: { sinceVersion: '1.14.0', replacement: 'sonar integrate <agent>' },
        options: [],
      },
      {
        fullName: 'sonar admin',
        description: 'Admin tools',
        stage: 'alpha',
        visibility: 'alpha',
        cloudOnly: false,
        requiresVortex: false,
        options: [],
      },
    ];

    const formatted = formatAvailabilityEvidence(current, parsed?.commands ?? null, '1.13.1.18209');

    expect(formatted).toContain(
      '- sonar analyze container [stable, SonarQube Cloud only] — Analyze a local container image with SonarQube Cloud Advanced Security',
    );
    expect(formatted).toContain('- sonar stats [beta] — Show what the CLI caught');
    expect(formatted).toContain(
      '- sonar architecture install-skill: beta -> deprecated, since 1.14.0, replacement: sonar integrate <agent>',
    );
    expect(formatted).toContain(
      '- sonar system status: removed --json (deprecated since 1.9; replacement: --format json)',
    );
    expect(formatted).toContain(
      'Private / Alpha commands and options (omit from all sections):\n- sonar admin [alpha]',
    );
  });

  it('returns null on malformed JSON', () => {
    expect(parseCommandsJsonSnapshot('not json')).toBeNull();
    expect(parseCommandsJsonSnapshot('{}')).toBeNull();
  });
});
