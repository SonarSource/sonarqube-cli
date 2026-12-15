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

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { describeError } from './describe-error.ts';

const gh = promisify(execFile);
const PR_BATCH_SIZE = 20;
const PR_BODY_LIMIT = 1600;
const PR_FIELDS = 'number title body mergedAt repository{nameWithOwner}';
const CAG_UPDATE =
  /\b(?:bump(?:ed)?|updat(?:e|ed)|upgrad(?:e|ed))\s+(?:the\s+)?(?:bundled\s+)?(?:CAG|(?:sonar[- ])?context[- ]augmentation)\b|\b(?:CAG|(?:sonar[- ])?context[- ]augmentation)\s+(?:version\s+)?(?:to\s+|→\s*)?v?\d+\.\d+/i;

export interface CommitEntry {
  sha: string;
  subject: string;
}

export interface PullRequestEvidence {
  pullRequests: string;
  warnings: string[];
}

interface PullRequest {
  number: number;
  title: string;
  body: string | null;
  mergedAt: string | null;
  repository: { nameWithOwner: string };
}

type Lookup = PullRequest | { associatedPullRequests?: { nodes: (PullRequest | null)[] } } | null;

function queryFor(batch: CommitEntry[]): string {
  const aliases = batch.map(({ sha, subject }, i) => {
    const number = /\(#(\d+)\)\s*$/.exec(subject)?.[1];
    const lookup = number
      ? `pullRequest(number:${number}){${PR_FIELDS}}`
      : `object(expression:${JSON.stringify(sha)}){... on Commit{associatedPullRequests(first:10){nodes{${PR_FIELDS}}}}}`;
    return `c${i}:${lookup}`;
  });
  return `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${aliases.join(' ')}}}`;
}

async function lookupPRs(
  batch: CommitEntry[],
  repo: string,
): Promise<Record<string, Lookup> | null> {
  const [owner, name] = repo.split('/');
  let stdout: string;
  try {
    ({ stdout } = await gh(
      'gh',
      [
        'api',
        'graphql',
        '-f',
        `query=${queryFor(batch)}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
      ],
      {
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    ));
  } catch (error) {
    // gh exits nonzero for a failed alias even when other lookups succeeded.
    console.error(`GitHub PR lookup: ${outputOf(error, 'stderr').trim() || describeError(error)}`);
    stdout = outputOf(error, 'stdout');
  }
  if (!stdout) return null;
  try {
    const response = JSON.parse(stdout) as {
      data?: { repository?: Record<string, Lookup> | null } | null;
    };
    return response?.data?.repository ?? null;
  } catch {
    return null;
  }
}

function outputOf(error: unknown, stream: 'stdout' | 'stderr'): string {
  if (typeof error !== 'object' || error === null) return '';
  const output: unknown = Reflect.get(error, stream);
  return typeof output === 'string' ? output : '';
}

function releaseSection(body: string): string {
  const heading = /^(#{1,6})[ \t]+release notes[ \t:#]*$/im.exec(body);
  if (!heading) return '';
  const boundary = new RegExp(
    `^(?:#{1,${heading[1].length}}[ \\t]+|[ \\t]*(?:-{3,}|_{3,}|\\*{3,})[ \\t]*$)`,
    'm',
  );
  const section = body
    .slice(heading.index + heading[0].length)
    .split(boundary, 1)[0]
    .trim();
  return /\b(?:TODO|TBD)\b/i.test(section) ? '' : section;
}

function prExcerpt(body: string): string {
  if (/^This PR contains the following updates:\s*$/m.test(body)) return '';
  return body
    .split(/^#{1,6}\s+(?:validation|verification|testing|test plan|summary by gitar)\b/im, 1)[0]
    .replaceAll(/^\[[^\]]+\]:.*$/gm, '')
    .trim()
    .slice(0, PR_BODY_LIMIT);
}

interface Excerpt {
  text: string;
  warning?: string;
}

/** A Context Augmentation update contributes its "Release notes" section, any other PR its description. */
function excerptFor(pr: PullRequest, commit: CommitEntry, repo: string): Excerpt {
  const body = (pr.body ?? '').replaceAll('\r\n', '\n').replaceAll(/<!--[\s\S]*?-->/g, '');
  if (!CAG_UPDATE.test(`${pr.title} ${commit.subject}`)) return { text: prExcerpt(body) };
  const text = releaseSection(body);
  if (text) return { text };
  return {
    text: '',
    warning: `Fill in the product-specific Release Notes for https://github.com/${repo}/pull/${pr.number}.`,
  };
}

function mergedPRs(item: Lookup | undefined, repo: string): PullRequest[] {
  if (!item) return [];
  const prs = 'number' in item ? [item] : (item.associatedPullRequests?.nodes ?? []);
  return prs.filter(
    (pr): pr is PullRequest =>
      Boolean(pr?.mergedAt) && pr?.repository.nameWithOwner.toLowerCase() === repo.toLowerCase(),
  );
}

export async function fetchPullRequestsForCommits(
  commits: CommitEntry[],
  repo: string,
): Promise<PullRequestEvidence> {
  const notes: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<number>();
  for (let offset = 0; offset < commits.length; offset += PR_BATCH_SIZE) {
    const batch = commits.slice(offset, offset + PR_BATCH_SIZE);
    const data = await lookupPRs(batch, repo);
    if (!data)
      warnings.push(
        `PR descriptions unavailable for the batch starting at commit ${batch[0].sha}.`,
      );
    for (const [i, commit] of batch.entries()) {
      const prs = mergedPRs(data?.[`c${i}`], repo);
      if (!prs.length && CAG_UPDATE.test(commit.subject)) {
        warnings.push(
          `Check the Context Augmentation update in https://github.com/${repo}/commit/${commit.sha}.`,
        );
      }
      for (const pr of prs) {
        if (seen.has(pr.number)) continue;
        seen.add(pr.number);
        const { text, warning } = excerptFor(pr, commit, repo);
        if (text) notes.push(`#${pr.number} ${pr.title}\n${text}`);
        if (warning) warnings.push(warning);
      }
    }
  }
  return { pullRequests: notes.join('\n\n'), warnings };
}
