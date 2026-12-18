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

import { renderDryRunClosing } from '@/commands/init/ending-output.ts';
import type { InitOutcome } from '@/commands/init/init-outcome.ts';
import { renderInitOutcome, renderProjectDashboards } from '@/commands/init/output.ts';
import type { ResolvedAuth } from '@/core/auth/auth-resolver.ts';

import { FakeConsole } from '../../../_common/fake-console.ts';

const AUTH = { serverUrl: 'https://sonarcloud.io/' } as ResolvedAuth;
const URL = (key: string) => `https://sonarcloud.io/project/overview?id=${key}`;

function render(outcome: InitOutcome): string[] {
  const console = new FakeConsole();
  renderProjectDashboards(outcome, AUTH, console);
  return console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
}

describe('renderProjectDashboards', () => {
  it.each<[string, InitOutcome, string[]]>([
    [
      'an already set up directory',
      { kind: 'complete', projectKeys: ['k'], issues: [] },
      [`Project dashboard: ${URL('k')}`],
    ],
    [
      'a monorepo with several projects',
      { kind: 'complete', projectKeys: ['a', 'b'], issues: [] },
      [`Project dashboard (a): ${URL('a')}`, `Project dashboard (b): ${URL('b')}`],
    ],
    [
      'a linked existing project',
      { kind: 'linked', projectKey: 'k', projectRoot: '/repo' },
      [`Project dashboard: ${URL('k')}`],
    ],
    [
      'a bound new project',
      { kind: 'bound', projectKey: 'k', projectRoot: '/repo' },
      [`Project dashboard: ${URL('k')}`],
    ],
    [
      'a project key that needs escaping',
      { kind: 'linked', projectKey: 'a b', projectRoot: '/repo' },
      [`Project dashboard: ${URL('a%20b')}`],
    ],
  ])('prints the link for %s', (_name, outcome, expected) => {
    expect(render(outcome)).toEqual(expected);
  });

  it('prints nothing for a declined creation', () => {
    expect(render({ kind: 'declined' })).toEqual([]);
  });

  it('prints nothing when the account has no organization', () => {
    expect(render({ kind: 'no-organization' })).toEqual([]);
  });

  it('prints no separate links for a monorepo, whose summary carries them', () => {
    expect(
      render({ kind: 'monorepo', roots: [{ path: 'a', kind: 'configured', projectKey: 'a' }] }),
    ).toEqual([]);
  });
});

describe('renderInitOutcome', () => {
  it('renders a no-organization run without credentials, keeping a preview to the plain fact', () => {
    const console = new FakeConsole();

    renderInitOutcome({ kind: 'no-organization' }, undefined, console, true);

    const printed = console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
    expect(printed).toEqual(['No organization was created.']);
    expect(console.calls.some((c) => c.method === 'note')).toBe(false);
  });

  it('summarizes a monorepo run by outcome and explains how to resume', () => {
    const console = new FakeConsole();

    renderInitOutcome(
      {
        kind: 'monorepo',
        roots: [
          { path: 'api', kind: 'bound', projectKey: 'api-key' },
          { path: 'web', kind: 'skipped' },
          { path: 'docs', kind: 'failed', reason: 'Key is taken\nChoose another key.' },
        ],
      },
      undefined,
      console,
    );

    const printed = console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
    expect(printed.slice(0, 8)).toEqual([
      '',
      'Monorepo onboarding summary:',
      '  Created and bound to the repository (1):',
      '    api: api-key',
      '  Skipped (1):',
      '    web',
      '  Failed (1):',
      '    docs: Key is taken\n      Choose another key.',
    ]);
    expect(printed).toHaveLength(9);
    expect(printed[8]).toContain("run 'sonar init' again");
  });

  it('words a dry-run monorepo as a preview, without a resume hint', () => {
    const console = new FakeConsole();

    renderInitOutcome(
      {
        kind: 'monorepo',
        roots: [
          { path: 'api', kind: 'would-bind', projectKey: 'api-key' },
          { path: 'web', kind: 'would-link', projectKey: 'web-key' },
          { path: 'docs', kind: 'failed', reason: 'Key is taken' },
        ],
      },
      undefined,
      console,
      true,
    );

    const printed = console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
    expect(printed).toEqual([
      '',
      'Monorepo onboarding preview:',
      "Would create project 'api-key' for api, bound to the repository",
      "Would link web to the existing project 'web-key'",
      '  Would fail (1):',
      '    docs: Key is taken',
    ]);
  });

  it('puts the dashboard link on the line of each mapped root, and on none of the others', () => {
    const console = new FakeConsole();

    renderInitOutcome(
      {
        kind: 'monorepo',
        roots: [
          { path: 'a', kind: 'configured', projectKey: 'a' },
          { path: 'b', kind: 'linked', projectKey: 'b' },
          { path: 'c', kind: 'bound', projectKey: 'c' },
          { path: 'd', kind: 'skipped' },
          { path: 'e', kind: 'failed', reason: 'boom' },
        ],
      },
      AUTH,
      console,
    );

    const printed = console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
    expect(printed.slice(0, -1)).toEqual([
      '',
      'Monorepo onboarding summary:',
      '  Created and bound to the repository (1):',
      `    c: c - ${URL('c')}`,
      '  Mapped to the existing project (1):',
      `    b: b - ${URL('b')}`,
      '  Already configured (1):',
      `    a: a - ${URL('a')}`,
      '  Skipped (1):',
      '    d',
      '  Failed (1):',
      '    e: boom',
    ]);
    expect(printed.at(-1)).toContain("run 'sonar init' again");
  });

  it('links a configured root on the server the file records, not the active one', () => {
    const console = new FakeConsole();

    renderInitOutcome(
      {
        kind: 'monorepo',
        roots: [
          {
            path: 'api',
            kind: 'configured',
            projectKey: 'api-key',
            serverUrl: 'https://sq.example.com/',
          },
        ],
      },
      AUTH,
      console,
    );

    const printed = console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
    expect(printed).toContain(
      '    api: api-key - https://sq.example.com/project/overview?id=api-key',
    );
    expect(printed.join('\n')).not.toContain('sonarcloud.io');
  });

  it('does not suggest resuming when every root is configured', () => {
    const console = new FakeConsole();

    renderInitOutcome(
      { kind: 'monorepo', roots: [{ path: '.', kind: 'configured', projectKey: 'k' }] },
      undefined,
      console,
    );

    const printed = console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
    expect(printed.join('\n')).not.toContain('resume');
  });

  it('warns about a linked project the remote lacks and does not claim nothing is left to do', () => {
    const console = new FakeConsole();
    const auth = { orgKey: 'my-org', serverUrl: 'https://sonarcloud.io' } as ResolvedAuth;

    renderInitOutcome(
      {
        kind: 'complete',
        projectKeys: [],
        issues: [{ projectKey: 'gone', path: '.', problem: 'missing' }],
      },
      auth,
      console,
    );

    const printed = console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
    const warned = console.calls.filter((c) => c.method === 'warn').map((c) => String(c.args[0]));
    expect(warned).toEqual([
      ".sonar-config.json links 'gone', but no such project exists in organization my-org.",
    ]);
    expect(printed.join('\n')).not.toContain('Nothing left to set up');
    expect(printed.join('\n')).toContain("Relink with 'sonar link <project key>'");
    expect(printed.join('\n')).toContain("then run 'sonar init' again");
  });

  it('does not claim verified setup when a linked project could not be checked', () => {
    const console = new FakeConsole();
    const auth = { orgKey: 'my-org', serverUrl: 'https://sonarcloud.io' } as ResolvedAuth;

    renderInitOutcome(
      {
        kind: 'complete',
        projectKeys: ['k'],
        issues: [{ projectKey: 'k', path: '.', problem: 'unverified' }],
      },
      auth,
      console,
    );

    expect(console.calls.some((c) => c.method === 'warn')).toBe(false);
    expect(console.calls.some((c) => c.method === 'info')).toBe(true);
    const printed = console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
    expect(printed.join('\n')).not.toContain('Already set up. Nothing changed.');
  });

  it('lists the roots left as they are under Skipped with a short reason, without repeating the warnings', () => {
    const console = new FakeConsole();
    const auth = { orgKey: 'my-org', serverUrl: 'https://sonarcloud.io' } as ResolvedAuth;

    renderInitOutcome(
      {
        kind: 'monorepo',
        roots: [
          { path: 'api', kind: 'unavailable', projectKey: 'api-key', problem: 'missing' },
          { path: 'web', kind: 'conflict', projectKey: 'new-key', recordedKey: 'old-key' },
        ],
      },
      auth,
      console,
    );

    expect(console.calls.some((c) => c.method === 'warn')).toBe(false);
    const printed = console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
    expect(printed).toContain('  Skipped (2):');
    expect(printed).toContain('    api: api-key (not found on the remote)');
    expect(printed).toContain("    web: new-key (already mapped to 'old-key')");
    expect(printed.join('\n')).not.toContain('Failed');
    expect(printed.join('\n')).not.toContain('To resume');
  });

  it('points to folder arguments, and not to sonar link, when no root is mapped', () => {
    const console = new FakeConsole();

    renderInitOutcome({ kind: 'no-monorepo-roots' }, undefined, console);

    const printed = console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
    expect(printed.join('\n')).toContain('sonar init <folder>');
    expect(printed.join('\n')).not.toContain('sonar link');
  });

  it('says in the summary when a root got a project bound to the repository', () => {
    const console = new FakeConsole();

    renderInitOutcome(
      { kind: 'monorepo', roots: [{ path: 'api', kind: 'bound', projectKey: 'api-key' }] },
      undefined,
      console,
    );

    const printed = console.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
    expect(printed).toContain('  Created and bound to the repository (1):');
    expect(printed).toContain('    api: api-key');
  });
});

describe('single-project final output', () => {
  const auth = {
    serverUrl: 'https://sonarcloud.io',
    orgKey: 'org',
    connectionType: 'cloud',
  } as ResolvedAuth;

  it.each(['eligible', 'ineligible', 'unknown'] as const)(
    'orders final blocks for automatic analysis %s',
    (automaticAnalysis) => {
      const console = new FakeConsole();
      renderInitOutcome(
        { kind: 'bound', projectKey: 'key', projectRoot: '/repo', automaticAnalysis },
        auth,
        console,
        false,
        { agents: 'declined' },
      );
      expect(console.calls.map((call) => call.method)).toEqual([
        'phase',
        'phase',
        'text',
        'print',
        'note',
        'outro',
      ]);
      expect(console.calls[0]?.args[0]).toBe('Analysis');
      expect(console.calls[1]?.args[0]).toBe('Summary');
      expect(console.calls[4]?.args).toEqual([
        expect.arrayContaining([
          expect.stringContaining('Commit .sonar-config.json. Run sonar integrate'),
        ]),
        "What's next",
      ]);
      expect(console.calls[5]?.args[0]).toBe(
        automaticAnalysis !== 'ineligible'
          ? 'Setup complete. Results in a few minutes.'
          : 'Setup complete. Created project key.',
      );
    },
  );

  it('reads a failed eligibility check as eligible on SonarQube Cloud only', () => {
    const render = (automaticAnalysis: 'ineligible' | 'unknown', connectionType = 'cloud') => {
      const console = new FakeConsole();
      renderInitOutcome(
        { kind: 'bound', projectKey: 'key', projectRoot: '/repo', automaticAnalysis },
        { ...auth, connectionType } as ResolvedAuth,
        console,
      );
      return JSON.stringify(console.calls);
    };
    expect(render('ineligible')).toContain('This project should be analyzed in CI');
    expect(render('unknown')).toContain('Automatic analysis started on SonarQube Cloud');
    expect(render('unknown')).not.toContain('This project should be analyzed in CI');
    expect(render('unknown', 'on-premise')).not.toContain('Automatic analysis started');
  });

  it('reports agent changes and omits the integration next step after success', () => {
    const console = new FakeConsole();
    renderInitOutcome(
      { kind: 'linked', projectKey: 'key', projectRoot: '/repo' },
      auth,
      console,
      false,
      { agents: 'success', signedIn: true },
    );
    const output = JSON.stringify(console.calls);
    expect(output).toContain('Configured coding agents');
    expect(output).toContain('Signed in to SonarQube');
    expect(output).not.toContain('Run sonar integrate');
    expect(output).toContain('Push a commit or open a pull request');
  });

  it('names the unchanged sign-in when the login is known', () => {
    const console = new FakeConsole();
    renderInitOutcome(
      { kind: 'linked', projectKey: 'key', projectRoot: '/repo' },
      auth,
      console,
      false,
      { login: 'alex' },
    );
    expect(JSON.stringify(console.calls)).toContain('Unchanged: active sign-in as alex');
  });

  it('uses administrator guidance for Server', () => {
    const console = new FakeConsole();
    renderInitOutcome(
      { kind: 'bound', projectKey: 'key', projectRoot: '/repo', automaticAnalysis: 'eligible' },
      { ...auth, connectionType: 'on-premise' } as ResolvedAuth,
      console,
    );
    expect(JSON.stringify(console.calls)).toContain('Ask your SonarQube admin');
    expect(JSON.stringify(console.calls)).not.toContain('Automatic analysis started');
  });

  it('uses the generated pipeline in Server analysis and next steps', () => {
    const console = new FakeConsole();
    renderInitOutcome(
      { kind: 'linked', projectKey: 'key', projectRoot: '/repo' },
      { ...auth, connectionType: 'on-premise' } as ResolvedAuth,
      console,
      false,
      {
        pipeline: {
          path: '.github/workflows/sonarqube.yml',
          platform: 'github',
          nextSteps: 'Add a SonarQube analysis token as the repository secret SONAR_TOKEN.',
        },
      },
    );
    const output = JSON.stringify(console.calls);
    expect(output).toContain('CI analysis is configured in .github/workflows/sonarqube.yml');
    expect(console.findCall('phase', 'Summary')?.args[1]).toContainEqual({
      text: 'Generated .github/workflows/sonarqube.yml',
      status: 'done',
    });
    expect(output).toContain('Commit .sonar-config.json and .github/workflows/sonarqube.yml');
    expect(output).toContain('SONAR_TOKEN');
    expect(output).not.toContain('Ask your SonarQube admin');
  });

  it.each(['eligible', 'unknown'] as const)(
    'keeps the generated pipeline guidance on Cloud when automatic analysis is %s',
    (automaticAnalysis) => {
      const console = new FakeConsole();
      renderInitOutcome(
        { kind: 'bound', projectKey: 'key', projectRoot: '/repo', automaticAnalysis },
        auth,
        console,
        false,
        {
          pipeline: {
            path: '.github/workflows/sonarqube.yml',
            platform: 'github',
            nextSteps: 'Add a SonarQube analysis token as the repository secret SONAR_TOKEN.',
          },
        },
      );
      const output = JSON.stringify(console.calls);
      expect(output).toContain('CI analysis is configured in .github/workflows/sonarqube.yml');
      expect(output).toContain('SONAR_TOKEN');
      expect(output).not.toContain('Automatic analysis started');
      expect(output).not.toContain('Results in a few minutes');
    },
  );

  it('uses administrator guidance for a verified Server rerun', () => {
    const console = new FakeConsole();
    renderInitOutcome(
      { kind: 'complete', projectKeys: ['key'], issues: [] },
      { ...auth, connectionType: 'on-premise' } as ResolvedAuth,
      console,
    );
    expect(JSON.stringify(console.calls)).toContain('Ask your SonarQube admin');
    expect(JSON.stringify(console.calls)).not.toContain('Push a commit');
  });

  it('keeps a verified rerun short and ends with its outcome', () => {
    const console = new FakeConsole();
    renderInitOutcome({ kind: 'complete', projectKeys: ['key'], issues: [] }, auth, console);
    expect(console.calls.map((call) => call.method)).toEqual([
      'print',
      'print',
      'print',
      'print',
      'outro',
    ]);
    expect(console.calls.at(-1)?.args[0]).toBe('Already set up. Nothing changed.');
  });
});

describe('endings that do not end on a single project', () => {
  const cloud = {
    serverUrl: 'https://sonarcloud.io',
    orgKey: 'org',
    connectionType: 'cloud',
  } as ResolvedAuth;
  const server = {
    serverUrl: 'https://sq.example.com',
    connectionType: 'on-premise',
  } as ResolvedAuth;

  function lines(console: FakeConsole, method: string): string[] {
    return console.calls.filter((c) => c.method === method).map((c) => String(c.args[0]));
  }
  function note(console: FakeConsole): { lines: string[]; title: unknown } {
    const call = console.calls.find((c) => c.method === 'note');
    return { lines: (call?.args[0] ?? []) as string[], title: call?.args[1] };
  }

  describe('declined', () => {
    it('lists the next steps and ends on the stop line', () => {
      const console = new FakeConsole();

      renderInitOutcome({ kind: 'declined' }, cloud, console);

      expect(note(console)).toEqual({
        title: "What's next",
        lines: [
          "Run 'sonar init' again when you're ready to set up a project",
          'Run sonar integrate for secrets scanning in your coding agents. It works without a project',
        ],
      });
      expect(lines(console, 'info')).toEqual(['Setup stopped. No project was set up.']);
      expect(console.calls.at(-1)?.method).toBe('info');
      expect(lines(console, 'print')).toEqual([]);
    });

    it.each(['success', 'already_done'] as const)(
      'leaves out sonar integrate when coding agents are set up (%s)',
      (agents) => {
        const console = new FakeConsole();

        renderInitOutcome({ kind: 'declined' }, cloud, console, false, { agents });

        expect(note(console).lines).toEqual([
          "Run 'sonar init' again when you're ready to set up a project",
        ]);
      },
    );
  });

  describe('no organization', () => {
    it.each([
      ['https://sonarcloud.io', 'https://sonarcloud.io/create-organization'],
      ['https://sonarqube.us', 'https://sonarqube.us/create-organization'],
      ['https://sonarqube.au', 'https://sonarqube.au/create-organization'],
      [undefined, 'https://sonarqube.us/create-organization'],
      ['https://not-a-cloud-host.example.com', 'https://sonarqube.us/create-organization'],
    ])('links the region of %s as %s', (serverUrl, expected) => {
      const console = new FakeConsole();

      renderInitOutcome({ kind: 'no-organization', serverUrl }, undefined, console);

      expect(note(console).lines).toEqual([
        `Create or join an organization, then run 'sonar init' again: ${expected}`,
        'Run sonar integrate for secrets scanning. It works without an organization',
      ]);
      expect(lines(console, 'info')).toEqual(['Setup stopped at Organization.']);
    });

    it('leaves out sonar integrate when coding agents are set up', () => {
      const console = new FakeConsole();

      renderInitOutcome({ kind: 'no-organization' }, undefined, console, false, {
        agents: 'already_done',
      });

      expect(note(console).lines).toHaveLength(1);
    });
  });

  describe('several folders', () => {
    const created = { path: 'services/api', kind: 'bound', projectKey: 'api' } as const;
    const linkedRoot = { path: 'services/web', kind: 'linked', projectKey: 'web' } as const;

    function blocks(console: FakeConsole): string[] {
      return console.calls
        .filter((c) => ['phase', 'print', 'note', 'outro', 'info'].includes(c.method))
        .filter((c) => c.method !== 'print' || String(c.args[0]).startsWith('Projects:'))
        .map((c) => (c.method === 'phase' ? `phase:${String(c.args[0])}` : c.method));
    }

    it("ends with Analysis, Summary, link, What's next and the outcome, counting what changed", () => {
      const console = new FakeConsole();

      renderInitOutcome({ kind: 'monorepo', roots: [created, linkedRoot] }, cloud, console, false, {
        signedIn: false,
        agents: 'already_done',
      });

      expect(blocks(console)).toEqual(['phase:Analysis', 'phase:Summary', 'note', 'outro']);
      const phases = console.calls.filter((c) => c.method === 'phase');
      expect(phases[0].args[1]).toEqual([
        { text: 'Monorepo projects are analyzed in CI.', status: 'info' },
      ]);
      expect(phases[1].args[1]).toEqual([
        { text: '2 SonarQube projects: 1 created, 1 linked', status: 'done' },
        { text: 'Saved .sonar-config.json (2 folders)', status: 'done' },
      ]);
      expect(lines(console, 'print').filter((line) => line.startsWith('Projects:'))).toEqual([]);
      expect(note(console).lines).toEqual([
        'Commit .sonar-config.json.',
        'Add SonarQube analysis for each folder to your CI: https://docs.sonarsource.com/sonarqube-cloud/advanced-setup/monorepo-support',
      ]);
      expect(lines(console, 'outro')).toEqual(['Setup complete. 2 SonarQube projects.']);
      expect(lines(console, 'text')).toEqual([
        'Unchanged: active sign-in, organization org, coding agents',
      ]);
    });

    it('suggests sonar integrate while coding agents are not set up', () => {
      const console = new FakeConsole();

      renderInitOutcome({ kind: 'monorepo', roots: [created] }, cloud, console, false, {
        agents: 'declined',
      });

      expect(note(console).lines[0]).toBe(
        'Commit .sonar-config.json. Run sonar integrate to set up coding agents.',
      );
    });

    it('tells a SonarQube Server admin to add the analysis, without a link to an organization', () => {
      const console = new FakeConsole();

      renderInitOutcome({ kind: 'monorepo', roots: [linkedRoot] }, server, console);

      const analysis = console.calls.find((c) => c.method === 'phase');
      expect(analysis?.args[1]).toEqual([
        { text: 'No analysis yet. Results come from CI.', status: 'info' },
      ]);
      expect(note(console).lines[1]).toBe(
        'Ask your SonarQube admin to add SonarQube analysis to your CI.',
      );
      expect(lines(console, 'print').some((line) => line.startsWith('Projects:'))).toBe(false);
    });

    it('counts only the folders that are set up, and ends on Setup incomplete', () => {
      const console = new FakeConsole();

      renderInitOutcome(
        {
          kind: 'monorepo',
          roots: [
            created,
            { path: 'docs', kind: 'failed', reason: 'boom' },
            { path: 'x', kind: 'skipped' },
          ],
        },
        cloud,
        console,
      );

      const summary = console.calls.filter((c) => c.method === 'phase')[1];
      expect(summary.args[1]).toEqual([
        { text: '1 SonarQube project: 1 created', status: 'done' },
        { text: 'Saved .sonar-config.json (1 folder)', status: 'done' },
      ]);
      expect(lines(console, 'outro')).toEqual([]);
      expect(lines(console, 'info')).toEqual(['Setup incomplete. 1 of 3 folders set up.']);
    });

    it('shows no Analysis or Summary when no folder is set up', () => {
      const console = new FakeConsole();

      renderInitOutcome(
        { kind: 'monorepo', roots: [{ path: 'docs', kind: 'failed', reason: 'boom' }] },
        cloud,
        console,
      );

      expect(console.calls.some((c) => c.method === 'phase' || c.method === 'note')).toBe(false);
      expect(lines(console, 'info')).toEqual(['Setup incomplete. 0 of 1 folder set up.']);
    });

    it('reports already configured folders as nothing changed', () => {
      const console = new FakeConsole();

      renderInitOutcome(
        { kind: 'monorepo', roots: [{ path: 'a', kind: 'configured', projectKey: 'a' }] },
        cloud,
        console,
      );

      expect(console.calls.some((c) => c.method === 'phase')).toBe(false);
      // Nothing was written, so there is no config file to commit.
      expect(note(console).lines).toEqual([
        'Push a commit or open a pull request to start a new analysis.',
      ]);
      expect(lines(console, 'outro')).toEqual(['Already set up. Nothing changed.']);
    });
  });

  describe('dry run', () => {
    it('ends on how to apply the preview and says nothing changed', () => {
      const console = new FakeConsole();

      renderDryRunClosing(
        { kind: 'dry-run', action: { type: 'link', projectKey: 'k', projectRoot: '/repo' } },
        console,
      );

      expect(note(console)).toEqual({
        title: "What's next",
        lines: ['Run without --dry-run to apply'],
      });
      expect(lines(console, 'info')).toEqual(['Dry run complete. Nothing was changed.']);
      expect(console.calls.at(-1)?.method).toBe('info');
    });

    it('offers nothing to apply when the preview would change nothing', () => {
      const console = new FakeConsole();

      renderDryRunClosing(
        { kind: 'monorepo', roots: [{ path: 'a', kind: 'configured', projectKey: 'a' }] },
        console,
      );

      expect(console.calls.some((c) => c.method === 'note')).toBe(false);
      expect(lines(console, 'info')).toEqual(['Dry run complete. Nothing was changed.']);
    });

    it('prints none of the real run blocks in a preview', () => {
      const console = new FakeConsole();

      renderInitOutcome(
        { kind: 'monorepo', roots: [{ path: 'a', kind: 'would-bind', projectKey: 'a' }] },
        cloud,
        console,
        true,
      );

      expect(console.calls.some((c) => ['phase', 'note', 'outro', 'info'].includes(c.method))).toBe(
        false,
      );
    });
  });
});
