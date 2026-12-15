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

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { TestHarness } from '../../harness';

describe('init help', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await TestHarness.create();
  });

  afterEach(async () => {
    await harness.dispose();
  });

  it('shows the grouped options and folder argument', async () => {
    const result = await harness.run('init --help', { extraEnv: { COLUMNS: '80' } });
    expect(result.exitCode).toBe(0);

    const out = result.stdout;
    expect(out).toContain('Usage: sonar init [folder...] [options]');
    // Group headings must appear in this order
    const headings = ['Arguments:', 'Project (choose one; without it, init asks):', 'Options:'];
    const positions = headings.map((heading) => out.indexOf(heading));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));

    const section = (heading: string, next?: string) =>
      out.slice(out.indexOf(heading), next ? out.indexOf(next) : undefined);
    const project = section(headings[1], headings[2]);
    expect(project).toContain('--link [key]');
    expect(project).toContain('--bind');
    expect(project).not.toContain('--dry-run');

    const options = section(headings[2], 'What it does');
    for (const flag of ['--dry-run', '--non-interactive', '--dop-setting <key>', '--help']) {
      expect(options).toContain(flag);
    }
    expect(options).not.toContain('--link');
    expect(options).not.toContain('--bind');
    expect(options).not.toContain('(default: false)');
    for (const flag of ['--path', '--root', '--monorepo']) {
      expect(out).not.toContain(flag);
    }

    const descriptions = out.replace(/\s+/g, ' ');
    for (const description of [
      'Folders to set up, one SonarQube project each. Add =<key> to use an existing project (default: current folder)',
      'Use an existing project: the one found for this repo, or <key>',
      'Bind this repo: link its project if it exists, otherwise create one (default with --non-interactive)',
      'Preview the changes without making them. Sign in first',
      'Never prompt. Stops with a hint when it needs an answer',
      'SonarQube Server: the DevOps platform setting to bind through',
    ]) {
      expect(descriptions).toContain(description);
    }
  });

  it('starts the description with the result, then says init is safe to run again', async () => {
    const result = await harness.run('init --help', { extraEnv: { COLUMNS: '80' } });
    expect(result.exitCode).toBe(0);

    const description = result.stdout.replace(/\s+/g, ' ');
    const lead = 'Connect this repo to SonarQube projects.';
    const lines = [
      'Signs you in, picks your organization, and links an existing SonarQube project or creates one bound to your repository.',
      "Safe to run again: it picks up from what's already set up.",
    ];
    expect(description).toContain(`Usage: sonar init [folder...] [options] ${lead} ${lines[0]}`);
    expect(description).toContain(lines[1]);
    expect(description).not.toContain('Set up SonarQube for this project');
  });

  it('says what it does on SonarQube Cloud, including the organization and the Free plan', async () => {
    harness.withAuth('https://sonarcloud.io', 'init-token', 'my-org');

    const result = await harness.run('init --help', { extraEnv: { COLUMNS: '80' } });
    expect(result.exitCode).toBe(0);

    const block = result.stdout.slice(result.stdout.indexOf('What it does'));
    expect(block).toContain('Your machine       Saves your sign-in');
    expect(block).toContain('SonarQube Cloud    Creates an organization (Free plan) if you');
    expect(block).toContain('binds it to your repository');
    expect(block).toContain('This folder        Writes .sonar-config.json');
    expect(block).not.toContain('SonarQube Server');
  });

  it('says what it does without an organization or a Free plan on SonarQube Server', async () => {
    harness.withAuth('https://sonarqube.example.com', 'init-token');

    const result = await harness.run('init --help', { extraEnv: { COLUMNS: '80' } });
    expect(result.exitCode).toBe(0);

    const block = result.stdout.slice(
      result.stdout.indexOf('What it does'),
      result.stdout.indexOf('Examples'),
    );
    expect(block).toContain('SonarQube Server   Creates or links a project');
    expect(block).toContain('This folder        Writes .sonar-config.json');
    expect(block).not.toContain('SonarQube Cloud');
    expect(block).not.toMatch(/organization|Free plan/i);
  });

  it('lists the examples with folder arguments and says =<key> uses an existing project', async () => {
    const result = await harness.run('init --help', { extraEnv: { COLUMNS: '80' } });
    expect(result.exitCode).toBe(0);

    const examples = result.stdout.slice(result.stdout.indexOf('Examples'));
    for (const line of [
      'sonar init                         Set up this folder, step by step',
      'sonar init --dry-run               Preview what would change',
      'sonar init --link                  Use the project found for this repo',
      "sonar init --bind                  Link or create this repo's project",
      'sonar init services/api services/web',
      'One project per folder',
      'sonar init services/api=acme_api   Use an existing project for a folder',
      'sonar init --non-interactive       For scripts and coding agents',
    ]) {
      expect(examples).toContain(line);
    }
    expect(examples).not.toMatch(/--(path|root|monorepo)/);
  });
});
