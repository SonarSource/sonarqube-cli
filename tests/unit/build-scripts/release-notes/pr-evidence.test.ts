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

import {
  extractPrContext,
  extractReleaseNotesSection,
  fetchPullRequestsForCommits,
  type GraphQlPullRequest,
  type GraphQlRunner,
  isBundledCagUpdate,
} from '../../../../build-scripts/release-notes/pr-evidence.ts';

describe('extractReleaseNotesSection()', () => {
  it('keeps subheadings and stops at horizontal rules or peer headings', () => {
    const withRule =
      '# Release Notes\n### Navigation\nC++ definitions.\n____\nUpdates package pin.';
    expect(extractReleaseNotesSection(withRule)).toBe('### Navigation\nC++ definitions.');

    const withPeerHeading = '## Release Notes\n- Search\n## Verification\npass';
    expect(extractReleaseNotesSection(withPeerHeading)).toBe('- Search');
  });

  it('rejects absent, empty, comment-only, and TODO/TBD placeholder sections', () => {
    for (const body of [
      'TODO: add release notes',
      '# Release Notes\n \n',
      '# Release Notes\n<!-- TODO: fill in -->',
      '# Release Notes\n- TBD',
      '## Release Notes\nTODO: fill this in',
    ]) {
      expect(extractReleaseNotesSection(body)).toBe('');
    }
  });

  it('preserves real notes that strip template comments or mention TODO in prose', () => {
    expect(
      extractReleaseNotesSection('# Release Notes\nFix indexing of TODO comments.\n<!-- note -->'),
    ).toBe('Fix indexing of TODO comments.');
  });
});

describe('extractPrContext()', () => {
  it('strips comments, trailing verification/bot headings, and reference links', () => {
    const body = [
      '<!-- template comment -->',
      'Adds container image scanning support.',
      '',
      '[docs]: https://example.test/docs',
      '',
      '## Test Plan',
      '- ran unit tests',
      '## Summary by Gitar',
      'automated summary',
    ].join('\n');

    expect(extractPrContext(body)).toBe('Adds container image scanning support.');
  });
});

describe('isBundledCagUpdate()', () => {
  it('matches bundled Context Augmentation version bumps without false-matching plumbing PRs', () => {
    expect(isBundledCagUpdate('CLI-1783 Bump sonar-context-augmentation to 0.29.0.9021')).toBe(
      true,
    );
    expect(isBundledCagUpdate('Update CAG to 1.2')).toBe(true);
    expect(isBundledCagUpdate('Update bundled sonar-context-augmentation')).toBe(true);
    expect(isBundledCagUpdate('Refresh the context augmentation binary after CLI updates')).toBe(
      false,
    );
    expect(isBundledCagUpdate('Update context augmentation install timeout')).toBe(false);
  });
});

describe('fetchPullRequestsForCommits()', () => {
  const repo = 'example/product';

  function makePr(number: number, title: string, body: string | null): GraphQlPullRequest {
    return {
      number,
      title,
      body,
      mergedAt: '2026-12-08T00:00:00Z',
      repository: { nameWithOwner: repo },
    };
  }

  it('collects curated CAG notes, deduplicates PRs, filters foreign/unmerged PRs, and reports gaps', async () => {
    const update = makePr(7, 'Bump CAG', '# Release Notes\nC++ definitions\n___\nPackage pin');
    const missing = makePr(8, 'Update CAG to 1.2', 'TODO: Add release notes');
    const refresh = makePr(
      9,
      'Refresh the context augmentation binary after CLI updates',
      'Fixes broken installs',
    );
    const foreign: GraphQlPullRequest = {
      ...update,
      repository: { nameWithOwner: 'other/product' },
    };
    const unmerged: GraphQlPullRequest = { ...update, mergedAt: null };

    const runner: GraphQlRunner = () =>
      Promise.resolve({
        data: {
          repository: {
            c0: update,
            c1: missing,
            c2: refresh,
            c3: { associatedPullRequests: { nodes: [null, foreign, update] } },
            c4: unmerged,
          },
        },
      });

    const commits = [
      'Bump CAG (#7)',
      'Update CAG to 1.2 (#8)',
      'Refresh after updates (#9)',
      'Unnumbered commit',
      'Bump CAG (#10)',
    ].map((subject, idx) => ({ subject, sha: String(idx).padStart(40, '0') }));

    const result = await fetchPullRequestsForCommits(commits, repo, runner);

    expect(result.pullRequests.split('C++ definitions').length - 1).toBe(1);
    expect(result.pullRequests).toContain('Fixes broken installs');
    expect(result.pullRequests).not.toContain('Package pin');
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toContain('/pull/8');
    expect(result.warnings[1]).toContain('/commit/');
  });

  it('records a warning without crashing when a GraphQL batch fails', async () => {
    const runner: GraphQlRunner = () => Promise.reject(new Error('HTTP 502'));
    const commits = [{ subject: 'CLI-1 Something (#1)', sha: 'a'.repeat(40) }];

    const result = await fetchPullRequestsForCommits(commits, repo, runner);

    expect(result.pullRequests).toBe('');
    expect(result.warnings).toEqual([
      `PR descriptions unavailable for the batch starting at commit ${'a'.repeat(40)}.`,
    ]);
  });
});
