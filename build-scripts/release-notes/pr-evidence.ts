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

/**
 * Fetches merged product PR descriptions and bundled Context Augmentation
 * release notes for commits in a release range.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql';
const PR_BATCH_SIZE = 20;
const PR_CONTEXT_MAX_CHARS = 1600;
const GH_CLI_TIMEOUT_MS = 60_000;

const CAG_UPDATE_REGEX =
  /\b(?:bump(?:ed)?|upgrad(?:e|ed))\s+(?:the\s+)?(?:bundled\s+)?(?:CAG|(?:sonar[- ])?context[- ]augmentation)\b|\bupdat(?:e|ed)\s+(?:the\s+)?bundled\s+(?:CAG|(?:sonar[- ])?context[- ]augmentation)\b|\b(?:CAG|(?:sonar[- ])?context[- ]augmentation)\s+(?:version\s+)?(?:to\s+|→\s*)?v?\d+\.\d+/i;

const RELEASE_NOTES_HEADING_REGEX = /^(#{1,6})[ \t]+release notes[ \t]*:?[ \t]*#*[ \t]*$/im;
const PLACEHOLDER_LINE_REGEX = /^\s*(?:[-*]\s+)?(?:TODO|TBD)\b/im;
const TRAILING_BOILERPLATE_HEADING_REGEX =
  /^#{1,6}\s+(?:validation|verification|testing|test plan|summary by gitar)\b/im;
const PR_NUMBER_SUFFIX_REGEX = /\(#(\d+)\)\s*$/;

export interface CommitEntry {
  sha: string;
  subject: string;
}

export interface GraphQlPullRequest {
  number: number;
  title: string;
  body: string | null;
  mergedAt: string | null;
  repository: { nameWithOwner: string } | null;
}

export type GraphQlAliasResult =
  | GraphQlPullRequest
  | { associatedPullRequests?: { nodes?: (GraphQlPullRequest | null)[] | null } | null }
  | null
  | undefined;

export interface GraphQlResponse {
  data?: {
    repository?: Record<string, GraphQlAliasResult> | null;
  } | null;
  errors?: { message?: string }[];
}

export type GraphQlRunner = (
  query: string,
  variables: { owner: string; name: string },
) => Promise<GraphQlResponse>;

export interface PrEvidenceResult {
  pullRequests: string;
  warnings: string[];
}

/** Return true when a PR title or commit subject represents a bundled Context Augmentation bump. */
export function isBundledCagUpdate(text: string): boolean {
  return CAG_UPDATE_REGEX.test(text);
}

/** Extract the `Release Notes` section from a PR body, returning empty string when missing or placeholder. */
export function extractReleaseNotesSection(body: string): string {
  const normalized = body.replaceAll('\r\n', '\n');
  const heading = RELEASE_NOTES_HEADING_REGEX.exec(normalized);
  if (!heading?.[1]) {
    return '';
  }
  const headingDepth = heading[1].length;
  const afterHeading = normalized.slice(heading.index + heading[0].length);
  const boundary = new RegExp(
    `^(?:#{1,${headingDepth}}[ \\t]+|[ \\t]*(?:-{3,}|_{3,}|\\*{3,})[ \\t]*$)`,
    'm',
  );
  const rawSection = (afterHeading.split(boundary, 1)[0] ?? '').trim();
  // Strip HTML comments before checking content so template comments do not leak or trigger false TODO hits.
  const withoutComments = rawSection.replaceAll(/<!--[\s\S]*?-->/g, '').trim();
  if (!withoutComments || PLACEHOLDER_LINE_REGEX.test(withoutComments)) {
    return '';
  }
  return withoutComments;
}

/** Extract concise prose from a product PR body, excluding bot summaries and verification logs. */
export function extractPrContext(body: string): string {
  const normalized = body.replaceAll('\r\n', '\n');
  const withoutComments = normalized.replaceAll(/<!--[\s\S]*?-->/g, '');
  const prose = withoutComments.split(TRAILING_BOILERPLATE_HEADING_REGEX, 1)[0] ?? '';
  return prose
    .replaceAll(/^\[[^\]]+\]:.*$/gm, '')
    .trim()
    .slice(0, PR_CONTEXT_MAX_CHARS);
}

function buildPrBatchQuery(batch: CommitEntry[]): string {
  const fields = 'number title body mergedAt repository{nameWithOwner}';
  const selections = batch.map((commit, index) => {
    const numberMatch = PR_NUMBER_SUFFIX_REGEX.exec(commit.subject);
    const lookup = numberMatch?.[1]
      ? `pullRequest(number:${numberMatch[1]}){${fields}}`
      : `object(expression:${JSON.stringify(commit.sha)}){... on Commit{associatedPullRequests(first:10){nodes{${fields}}}}}`;
    return `c${index}:${lookup}`;
  });
  return `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${selections.join(' ')}}}`;
}

function isPullRequestNode(value: GraphQlAliasResult): value is GraphQlPullRequest {
  return Boolean(value && typeof value === 'object' && 'number' in value);
}

async function runGraphQlViaFetch(
  token: string,
  query: string,
  variables: { owner: string; name: string },
): Promise<GraphQlResponse> {
  const response = await fetch(GITHUB_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`GitHub GraphQL HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  return JSON.parse(text) as GraphQlResponse;
}

async function runGraphQlViaGhCli(
  query: string,
  variables: { owner: string; name: string },
): Promise<GraphQlResponse> {
  try {
    const { stdout } = await execFileAsync(
      'gh',
      [
        'api',
        'graphql',
        '-f',
        `query=${query}`,
        '-f',
        `owner=${variables.owner}`,
        '-f',
        `name=${variables.name}`,
      ],
      { timeout: GH_CLI_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
    );
    return JSON.parse(stdout) as GraphQlResponse;
  } catch (err: unknown) {
    // `gh api graphql` exits non-zero when GraphQL returns partial data alongside errors.
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    if (typeof execErr.stdout === 'string' && execErr.stdout.trim().startsWith('{')) {
      return JSON.parse(execErr.stdout) as GraphQlResponse;
    }
    const detail = execErr.stderr?.trim() || execErr.message || String(err);
    throw new Error(`gh api graphql failed: ${detail}`);
  }
}

function createDefaultGraphQlRunner(): GraphQlRunner {
  const token = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || '';
  if (token) {
    return (query, variables) => runGraphQlViaFetch(token, query, variables);
  }
  return runGraphQlViaGhCli;
}

function parseRepoSlug(repo: string): { owner: string; name: string } | null {
  const parts = repo.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  return { owner: parts[0], name: parts[1] };
}

/** Fetch merged PR evidence and unresolved warnings for all commits in the release range. */
export async function fetchPullRequestsForCommits(
  commits: CommitEntry[],
  repo: string,
  graphqlRunner: GraphQlRunner = createDefaultGraphQlRunner(),
): Promise<PrEvidenceResult> {
  if (commits.length === 0) {
    return { pullRequests: '', warnings: [] };
  }

  const slug = parseRepoSlug(repo);
  if (!slug) {
    return {
      pullRequests: '',
      warnings: [`Invalid repository slug "${repo}"; skipped PR evidence lookup.`],
    };
  }

  const batches: CommitEntry[][] = [];
  for (let start = 0; start < commits.length; start += PR_BATCH_SIZE) {
    batches.push(commits.slice(start, start + PR_BATCH_SIZE));
  }

  const batchResponses = await Promise.all(
    batches.map(async (batch) => {
      try {
        const response = await graphqlRunner(buildPrBatchQuery(batch), slug);
        if (response.errors && response.errors.length > 0) {
          const messages = response.errors
            .map((e) => e.message ?? 'unknown GraphQL error')
            .join('; ');
          console.error(
            `GitHub GraphQL warning for batch at ${batch[0]?.sha.slice(0, 7)}: ${messages}`,
          );
        }
        return { batch, data: response.data?.repository ?? null };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`GitHub GraphQL error for batch at ${batch[0]?.sha.slice(0, 7)}: ${message}`);
        return { batch, data: null };
      }
    }),
  );

  const notes: string[] = [];
  const warnings: string[] = [];
  const seenPrs = new Set<number>();
  const repoLower = repo.toLowerCase();

  for (const { batch, data } of batchResponses) {
    if (!data) {
      warnings.push(
        `PR descriptions unavailable for the batch starting at commit ${batch[0]?.sha ?? 'unknown'}.`,
      );
      continue;
    }

    for (let i = 0; i < batch.length; i++) {
      const commit = batch[i];
      if (!commit) {
        continue;
      }
      const item = data[`c${i}`];
      const rawPrs: (GraphQlPullRequest | null)[] = isPullRequestNode(item)
        ? [item]
        : (item?.associatedPullRequests?.nodes ?? []);

      const mergedPrs = rawPrs.filter(
        (pr): pr is GraphQlPullRequest =>
          pr !== null &&
          Boolean(pr.mergedAt) &&
          pr.repository?.nameWithOwner.toLowerCase() === repoLower,
      );

      if (mergedPrs.length === 0 && isBundledCagUpdate(commit.subject)) {
        warnings.push(
          `Check the Context Augmentation update in https://github.com/${repo}/commit/${commit.sha}.`,
        );
      }

      for (const pr of mergedPrs) {
        if (seenPrs.has(pr.number)) {
          continue;
        }
        seenPrs.add(pr.number);

        const body = pr.body ?? '';
        const combinedTitle = `${pr.title} ${commit.subject}`;
        let excerpt: string;
        if (isBundledCagUpdate(combinedTitle)) {
          excerpt = extractReleaseNotesSection(body);
          if (!excerpt) {
            warnings.push(
              `Fill in the product-specific Release Notes for https://github.com/${repo}/pull/${pr.number}.`,
            );
          }
        } else {
          excerpt = extractPrContext(body);
        }

        if (excerpt) {
          notes.push(`#${pr.number} ${pr.title}\n${excerpt}`);
        }
      }
    }
  }

  return { pullRequests: notes.join('\n\n'), warnings };
}
