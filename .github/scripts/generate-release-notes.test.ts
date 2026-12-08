import { afterEach, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { callAnthropic, fetchJiraTickets } from './generate-release-notes.ts';

const originalUser = process.env.JIRA_USER;
const originalToken = process.env.JIRA_TOKEN;
afterEach(() => {
  if (originalUser === undefined) delete process.env.JIRA_USER;
  else process.env.JIRA_USER = originalUser;
  if (originalToken === undefined) delete process.env.JIRA_TOKEN;
  else process.env.JIRA_TOKEN = originalToken;
});

test('enriches Jira keys past the original 40-ticket boundary', async () => {
  process.env.JIRA_USER = 'fixture';
  process.env.JIRA_TOKEN = 'fixture';
  const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected Jira request'));
  try {
    const commits = Array.from({ length: 93 }, (_, i) => ({
      subject: `CLI-${i + 1} change`,
      sha: 'abc',
    }));
    for (const { subject } of commits) {
      fetch.mockResolvedValueOnce(Response.json({ fields: { summary: subject } }));
    }
    const result = await fetchJiraTickets(commits);
    expect(result.map((ticket) => ticket.key)).toEqual(commits.map((c) => c.subject.split(' ')[0]));
  } finally {
    fetch.mockRestore();
  }
});

test('rejects truncated Markdown even if the response contains text', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      content: [{ type: 'text', text: 'Partial note' }],
      stop_reason: 'max_tokens',
    }),
  );
  try {
    await expect(callAnthropic('fixture', 'test-model', 'evidence')).rejects.toThrow('truncated');
    const payload = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    expect(payload.system).toBe(
      readFileSync(new URL('./release-notes-brief.md', import.meta.url), 'utf8'),
    );
    expect(payload.messages).toEqual([{ role: 'user', content: 'evidence' }]);
  } finally {
    fetch.mockRestore();
  }
});
