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

import { afterEach, describe, expect, it } from 'bun:test';

import {
  buildChangelogUrl,
  buildPrompt,
  callAnthropic,
  fetchJiraTickets,
  formatReviewSummary,
  parseArgs,
  shortVersion,
} from '../../../../build-scripts/release-notes/generate-release-notes.ts';

const originalUser = process.env.JIRA_USER;
const originalToken = process.env.JIRA_TOKEN;

afterEach(() => {
  if (originalUser === undefined) delete process.env.JIRA_USER;
  else process.env.JIRA_USER = originalUser;
  if (originalToken === undefined) delete process.env.JIRA_TOKEN;
  else process.env.JIRA_TOKEN = originalToken;
});

describe('fetchJiraTickets()', () => {
  it('enriches Jira keys in batches past the old 40-ticket cap', async () => {
    process.env.JIRA_USER = 'fixture';
    process.env.JIRA_TOKEN = 'fixture';
    const commits = Array.from({ length: 45 }, (_, i) => ({
      subject: `CLI-${i + 1} change`,
      sha: String(i).padStart(40, '0'),
    }));
    const summariesByKey = new Map(
      commits.map((commit) => [commit.subject.split(' ')[0] ?? '', commit.subject]),
    );
    const fakeFetch = ((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const key = /\/issue\/([^?]+)/.exec(url)?.[1] ?? '';
      const summary = summariesByKey.get(key);
      if (!summary) {
        return Promise.resolve(new Response('not found', { status: 404 }));
      }
      return Promise.resolve(Response.json({ fields: { summary } }));
    }) as typeof fetch;

    const result = await fetchJiraTickets(commits, fakeFetch);
    expect(result.map((ticket) => ticket.key)).toEqual(
      commits.map((commit) => commit.subject.split(' ')[0] ?? ''),
    );
  });
});

describe('callAnthropic()', () => {
  it('sends the explicit system prompt and rejects truncated Markdown', async () => {
    let capturedBody = '';
    const fakeFetch = ((_input: string | URL | Request, init?: RequestInit) => {
      capturedBody = typeof init?.body === 'string' ? init.body : '';
      return Promise.resolve(
        Response.json({
          content: [{ type: 'text', text: 'Partial note' }],
          stop_reason: 'max_tokens',
        }),
      );
    }) as typeof fetch;

    let caught: unknown;
    try {
      await callAnthropic(
        'fixture',
        'claude-sonnet-5-5',
        'system brief',
        'user evidence',
        fakeFetch,
      );
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('truncated');

    const payload = JSON.parse(capturedBody) as {
      system: string;
      messages: { role: string; content: string }[];
    };
    expect(payload.system).toBe('system brief');
    expect(payload.messages).toEqual([{ role: 'user', content: 'user evidence' }]);
  });
});

describe('buildPrompt()', () => {
  it('wraps evidence in explicit XML sections, shortens commit SHAs, and includes owner context', () => {
    const prompt = buildPrompt({
      releasedVersion: '1.14.0.18819',
      commits: [{ sha: 'abcdef1234567890abcdef1234567890abcdef12', subject: 'CLI-1 Add thing' }],
      jiraTickets: [],
      availability: 'Public CLI changes since 1.13.1.18209:',
      pullRequests: '#1 Add thing\nDetails',
      warnings: ['Fill in notes for PR #8'],
      releaseOwnerNotes: 'Available on Cloud EU and US.',
    });

    expect(prompt).toContain('Write GitHub release notes starting with # SonarQube CLI v1.14.0.');
    expect(prompt).toContain('<command_availability>\nPublic CLI changes');
    expect(prompt).toContain('<commits>\n- CLI-1 Add thing (abcdef1)\n</commits>');
    expect(prompt).not.toContain('abcdef1234567890');
    expect(prompt).toContain('<pull_requests>\n#1 Add thing\nDetails\n</pull_requests>');
    expect(prompt).toContain('<unresolved_evidence>');
    expect(prompt).toContain('- Fill in notes for PR #8');
    expect(prompt).toContain(
      '<release_owner_context>\nAvailable on Cloud EU and US.\n</release_owner_context>',
    );
  });
});

describe('CLI helpers', () => {
  it('parses --out, --review-out, --tag, and --dry-run', () => {
    expect(
      parseArgs([
        '--tag',
        '1.14.0.18819',
        '--out',
        'notes.md',
        '--review-out',
        'review.md',
        '--dry-run',
      ]),
    ).toEqual({
      tag: '1.14.0.18819',
      out: 'notes.md',
      reviewOut: 'review.md',
      dryRun: true,
    });
  });

  it('builds changelog URLs and short versions cleanly', () => {
    expect(shortVersion('1.14.0.18819')).toBe('1.14.0');
    expect(buildChangelogUrl('org/repo', '1.13.1.1', '1.14.0.2')).toBe(
      'https://github.com/org/repo/compare/1.13.1.1...1.14.0.2',
    );
    expect(buildChangelogUrl('org/repo', undefined, '1.14.0.2')).toBe(
      'https://github.com/org/repo/commits/1.14.0.2',
    );
    expect(formatReviewSummary('https://github.com/org/repo/compare/a...b', ['warn 1'])).toBe(
      '[Full changelog](https://github.com/org/repo/compare/a...b)\n- warn 1',
    );
  });
});
