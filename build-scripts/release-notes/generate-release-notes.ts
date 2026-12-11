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
 * Build-time script: generate GitHub release notes via the Anthropic API.
 *
 * Driven by the `prepare-release-notes` job in .github/workflows/prepare-release-notes.yml.
 * Can also be run locally for preview:
 *
 *   bun build-scripts/release-notes/generate-release-notes.ts --tag 1.14.0.18819 --dry-run
 *
 * In CI (RELEASED_VERSION + CLAUDE_CODE_API_KEY set):
 *
 *   bun build-scripts/release-notes/generate-release-notes.ts --out release-notes.md --review-out review.md
 *
 * Uses git for commit history, the canonical CLI command tree for availability,
 * GitHub GraphQL (via GH_TOKEN or `gh`) for PR descriptions, and optional Jira enrichment.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

import { collectCommandAvailability } from './command-availability.ts';
import { type CommitEntry, fetchPullRequestsForCommits } from './pr-evidence.ts';

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_API_VERSION = '2023-06-01';
const DEFAULT_MODEL = 'claude-sonnet-5-5';
const DEFAULT_GITHUB_REPOSITORY = 'SonarSource/sonarqube-cli';
// Adaptive thinking and the final Markdown share this limit.
const MAX_TOKENS = 16_384;
const ERROR_BODY_PREVIEW_CHARS = 500;
const JIRA_ERROR_BODY_PREVIEW_CHARS = 200;

// MAJOR.MINOR.PATCH — number of segments kept for the user-facing short version.
const SHORT_VERSION_SEGMENT_COUNT = 3;

// MAJOR.MINOR.PATCH.BUILD — our release tag format. Stray tags do not match this glob.
const RELEASE_TAG_GLOB = '[0-9]*.[0-9]*.[0-9]*.[0-9]*';

// Commit subjects that should not be considered changes from a user perspective.
const COMMIT_NOISE_PATTERNS: RegExp[] = [
  /^Prepare next development iteration\b/i,
  /^Bump (?:project )?version\b/i,
  /^Prepare release\b/i,
  /^\[Release]/i,
];

// JIRA enrichment. Issue keys look like `CLI-123`, `CODEFIX-456`, etc.
const JIRA_KEY_REGEX = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const JIRA_DEFAULT_BASE_URL = 'https://sonarsource.atlassian.net';
const JIRA_BATCH_SIZE = 10;
const JIRA_DESCRIPTION_MAX_CHARS = 800;

export interface CliArgs {
  out?: string;
  reviewOut?: string;
  tag?: string;
  dryRun: boolean;
}

export interface JiraParent {
  key: string;
  summary: string;
  issueType: string;
  status: string;
  // Jira's coarse status grouping: 'new' | 'indeterminate' | 'done' | 'undefined'.
  statusCategory: string;
}

export interface JiraTicket {
  key: string;
  summary: string;
  description: string;
  issueType: string;
  parent?: JiraParent;
}

export interface PromptInput {
  releasedVersion: string;
  commits: CommitEntry[];
  jiraTickets: JiraTicket[];
  availability: string;
  pullRequests: string;
  warnings: string[];
  releaseOwnerNotes: string;
}

interface AnthropicMessagesResponse {
  content?: { type: string; text?: string }[];
  error?: { type?: string; message?: string };
  stop_reason?: string;
}

function printUsageAndExit(code: number): never {
  console.error(
    [
      'Usage: bun build-scripts/release-notes/generate-release-notes.ts [options]',
      '',
      'Options:',
      '  --tag <tag>          Released version tag (overrides RELEASED_VERSION env).',
      '  --out <file>         Write the generated Markdown to this file.',
      '  --review-out <file>  Write operator review links and evidence warnings to this file.',
      '  --dry-run            Print the system and user prompts without calling the Anthropic API.',
      '  -h, --help           Show this help message.',
      '',
      'Environment:',
      '  RELEASED_VERSION     Released version tag (e.g. 1.14.0.18819). Required without --tag.',
      '  CLAUDE_CODE_API_KEY  Anthropic API key. Required unless --dry-run is set.',
      '  ANTHROPIC_MODEL      Override the model (default: ' + DEFAULT_MODEL + ').',
      '  GH_TOKEN             GitHub token for GraphQL PR descriptions (falls back to `gh` CLI).',
      '  GITHUB_REPOSITORY    owner/repo slug (default: ' + DEFAULT_GITHUB_REPOSITORY + ').',
      '  RELEASE_OWNER_NOTES  Optional public release context supplied by the release owner.',
      '  JIRA_USER            JIRA account email for fetching ticket context (optional).',
      '  JIRA_TOKEN           JIRA API token paired with JIRA_USER (optional).',
      '  JIRA_BASE_URL        Override the JIRA base URL (default: ' + JIRA_DEFAULT_BASE_URL + ').',
    ].join('\n'),
  );
  process.exit(code);
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--out':
        args.out = argv[++i];
        if (!args.out) {
          console.error('--out requires a file path');
          printUsageAndExit(2);
        }
        break;
      case '--review-out':
        args.reviewOut = argv[++i];
        if (!args.reviewOut) {
          console.error('--review-out requires a file path');
          printUsageAndExit(2);
        }
        break;
      case '--tag':
        args.tag = argv[++i];
        if (!args.tag) {
          console.error('--tag requires a value');
          printUsageAndExit(2);
        }
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '-h':
      case '--help':
        printUsageAndExit(0);
        break;
      default:
        console.error(`Unknown argument: ${arg}`);
        printUsageAndExit(2);
    }
  }
  return args;
}

function loadEditorialBrief(): string {
  return readFileSync(new URL('./release-notes-brief.md', import.meta.url), 'utf8').trim();
}

function tryGit(...args: string[]): string {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function shortVersion(tag: string): string {
  const parts = tag.split('.');
  return parts.length < SHORT_VERSION_SEGMENT_COUNT
    ? tag
    : parts.slice(0, SHORT_VERSION_SEGMENT_COUNT).join('.');
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return 'unknown error';
  }
}

/** Return the tag if it exists in git, otherwise HEAD (pre-release / draft-notes mode). */
function resolveUpperBound(tag: string): string {
  if (tryGit('rev-parse', '--verify', '--quiet', '--end-of-options', `${tag}^{commit}`)) {
    return tag;
  }
  console.error(
    `Tag "${tag}" not found in local git; using HEAD as upper bound (pre-release mode).`,
  );
  return 'HEAD';
}

function resolvePreviousTag(upper: string): string | undefined {
  const prev = tryGit(
    'describe',
    '--tags',
    '--abbrev=0',
    '--match',
    RELEASE_TAG_GLOB,
    '--end-of-options',
    `${upper}^`,
  );
  return prev || undefined;
}

function listCommits(previousTag: string | undefined, endRef: string): CommitEntry[] {
  const range = previousTag ? `${previousTag}..${endRef}` : endRef;
  const output = execFileSync(
    'git',
    ['log', '--no-merges', '--pretty=format:%H%x09%s', range, '--'],
    { encoding: 'utf8' },
  ).trim();
  if (!output) return [];
  return output
    .split('\n')
    .map<CommitEntry>((line) => {
      const tabIdx = line.indexOf('\t');
      if (tabIdx === -1) return { sha: '', subject: '' };
      return { sha: line.slice(0, tabIdx), subject: line.slice(tabIdx + 1) };
    })
    .filter((c) => c.sha && c.subject)
    .filter((c) => !COMMIT_NOISE_PATTERNS.some((rx) => rx.test(c.subject)));
}

export function buildChangelogUrl(
  repo: string,
  previousTag: string | undefined,
  targetRef: string,
): string {
  const base = `https://github.com/${repo}`;
  return previousTag
    ? `${base}/compare/${previousTag}...${targetRef}`
    : `${base}/commits/${targetRef}`;
}

export function formatReviewSummary(reviewChangelogUrl: string, warnings: string[]): string {
  return [
    `[Full changelog](${reviewChangelogUrl})`,
    ...warnings.map((warning) => `- ${warning}`),
  ].join('\n');
}

function extractJiraKeys(commits: CommitEntry[]): string[] {
  const set = new Set<string>();
  for (const c of commits) {
    for (const match of c.subject.matchAll(JIRA_KEY_REGEX)) {
      set.add(match[0]);
    }
  }
  return [...set];
}

async function fetchJiraTicket(
  baseUrl: string,
  authHeader: string,
  key: string,
  fetchImpl: typeof fetch,
): Promise<JiraTicket | null> {
  // Atlassian REST API v2 returns description as plain text (wiki markup),
  // which is much easier to feed into a prompt than the v3 ADF JSON.
  const url = `${baseUrl}/rest/api/2/issue/${encodeURIComponent(key)}?fields=summary,description,issuetype,parent`;
  const response = await fetchImpl(url, {
    headers: {
      authorization: authHeader,
      accept: 'application/json',
    },
  });
  if (!response.ok) {
    let detail = '';
    try {
      const body = (await response.text()).trim();
      if (body) detail = ` — ${body.slice(0, JIRA_ERROR_BODY_PREVIEW_CHARS)}`;
    } catch {
      // ignore body read errors
    }
    console.error(`  ${key}: ${response.status} ${response.statusText}, skipped${detail}`);
    return null;
  }
  const data = (await response.json()) as {
    fields?: {
      summary?: string;
      description?: string | null;
      issuetype?: { name?: string };
      parent?: {
        key?: string;
        fields?: {
          summary?: string;
          issuetype?: { name?: string };
          status?: {
            name?: string;
            statusCategory?: { key?: string };
          };
        };
      };
    };
  };
  const summary = data.fields?.summary?.trim() ?? '';
  if (!summary) return null;
  let description = (data.fields?.description ?? '').trim();
  if (description.length > JIRA_DESCRIPTION_MAX_CHARS) {
    description = description.slice(0, JIRA_DESCRIPTION_MAX_CHARS).trimEnd() + '…';
  }
  const parentRaw = data.fields?.parent;
  const parent: JiraParent | undefined = parentRaw?.key
    ? {
        key: parentRaw.key,
        summary: parentRaw.fields?.summary?.trim() ?? '',
        issueType: parentRaw.fields?.issuetype?.name?.trim() ?? '',
        status: parentRaw.fields?.status?.name?.trim() ?? '',
        statusCategory: parentRaw.fields?.status?.statusCategory?.key?.trim() ?? '',
      }
    : undefined;
  return {
    key,
    summary,
    description,
    issueType: data.fields?.issuetype?.name?.trim() ?? '',
    parent,
  };
}

export async function fetchJiraTickets(
  commits: CommitEntry[],
  fetchImpl: typeof fetch = fetch,
): Promise<JiraTicket[]> {
  const baseUrl = process.env.JIRA_BASE_URL?.trim() || JIRA_DEFAULT_BASE_URL;
  const user = process.env.JIRA_USER?.trim() ?? '';
  const token = process.env.JIRA_TOKEN?.trim() ?? '';
  if (!user || !token) {
    console.error('JIRA_USER / JIRA_TOKEN not set; skipping JIRA enrichment.');
    return [];
  }
  const keys = extractJiraKeys(commits);
  if (keys.length === 0) {
    console.error('No JIRA keys found in commit subjects.');
    return [];
  }
  console.error(`Fetching ${keys.length} JIRA ticket(s) from ${baseUrl}…`);
  const authHeader = `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;
  const tickets: JiraTicket[] = [];
  for (let start = 0; start < keys.length; start += JIRA_BATCH_SIZE) {
    const results = await Promise.all(
      keys.slice(start, start + JIRA_BATCH_SIZE).map((k) =>
        fetchJiraTicket(baseUrl, authHeader, k, fetchImpl).catch((err: unknown) => {
          console.error(`  ${k}: error fetching, skipped: ${describeError(err)}`);
          return null;
        }),
      ),
    );
    tickets.push(...results.filter((t): t is JiraTicket => t !== null));
  }
  return tickets;
}

function renderParentLine(parent: JiraParent | undefined): string {
  if (!parent) {
    return '';
  }
  const typePart = parent.issueType ? ` (${parent.issueType})` : '';
  const summary = parent.summary || '(no summary)';
  const status = parent.status || 'unknown';
  const categoryPart = parent.statusCategory ? ` [${parent.statusCategory}]` : '';
  return `\n_Parent epic ${parent.key}${typePart}: ${summary} — status: ${status}${categoryPart}_`;
}

function wrapSection(tag: string, content: string): string {
  return `<${tag}>\n${content}\n</${tag}>`;
}

export function buildPrompt(input: PromptInput): string {
  const short = shortVersion(input.releasedVersion);
  const commitsText =
    input.commits.length === 0
      ? '(No commits found between the previous tag and this one.)'
      : input.commits.map((c) => `- ${c.subject} (${c.sha.slice(0, 7)})`).join('\n');
  const jiraText =
    input.jiraTickets.length === 0
      ? '(No JIRA tickets resolved for this release.)'
      : input.jiraTickets
          .map((t) => {
            const issueTypePart = t.issueType ? ` (${t.issueType})` : '';
            const header = `### ${t.key}${issueTypePart}: ${t.summary}`;
            const parentLine = renderParentLine(t.parent);
            const body = t.description ? `\n\n${t.description}` : '';
            return `${header}${parentLine}${body}`;
          })
          .join('\n\n');

  const sections = [
    `Write GitHub release notes starting with # SonarQube CLI v${short}.`,
    wrapSection('command_availability', input.availability || '(Unavailable)'),
    wrapSection('commits', commitsText),
    wrapSection('pull_requests', input.pullRequests || '(No merged PR descriptions available.)'),
    wrapSection('jira_background', jiraText),
  ];

  if (input.warnings.length > 0) {
    sections.push(
      wrapSection(
        'unresolved_evidence',
        'Omit these unverified claims until the release owner resolves them:\n' +
          input.warnings.map((w) => `- ${w}`).join('\n'),
      ),
    );
  }

  const ownerNotes = input.releaseOwnerNotes.trim();
  if (ownerNotes) {
    sections.push(wrapSection('release_owner_context', ownerNotes));
  }

  return sections.join('\n\n');
}

export async function callAnthropic(
  apiKey: string,
  model: string,
  systemPrompt: string,
  prompt: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchImpl(ANTHROPIC_API_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_API_VERSION,
    },
    body: JSON.stringify({
      model,
      max_tokens: MAX_TOKENS,
      system: systemPrompt,
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `Anthropic API error ${response.status} ${response.statusText}: ${text.slice(0, ERROR_BODY_PREVIEW_CHARS)}`,
    );
  }

  let parsed: AnthropicMessagesResponse;
  try {
    parsed = JSON.parse(text) as AnthropicMessagesResponse;
  } catch {
    throw new Error(
      `Failed to parse Anthropic response as JSON: ${text.slice(0, ERROR_BODY_PREVIEW_CHARS)}`,
    );
  }

  if (parsed.error) {
    throw new Error(
      `Anthropic API error: ${parsed.error.type ?? 'unknown'}: ${parsed.error.message ?? text}`,
    );
  }

  if (parsed.stop_reason === 'max_tokens') {
    throw new Error(
      `Anthropic response was truncated (stop_reason=max_tokens, MAX_TOKENS=${MAX_TOKENS}). ` +
        'Review the output budget before regenerating.',
    );
  }

  const markdown = (parsed.content ?? [])
    .filter(
      (block): block is { type: 'text'; text: string } =>
        block.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text.trim())
    .join('\n\n')
    .trim();

  if (!markdown) {
    throw new Error('Anthropic response did not contain any text content');
  }

  return markdown;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const releasedVersion = args.tag ?? process.env.RELEASED_VERSION?.trim();
  if (!releasedVersion) {
    console.error('Missing released version: pass --tag <tag> or set RELEASED_VERSION.');
    process.exit(2);
  }

  const repo = process.env.GITHUB_REPOSITORY?.trim() || DEFAULT_GITHUB_REPOSITORY;
  const upper = resolveUpperBound(releasedVersion);
  const previousTag = resolvePreviousTag(upper);
  if (previousTag) {
    console.error(`Using previous tag: ${previousTag}`);
  } else {
    console.error('No previous release tag found — using full history up to the upper bound.');
  }

  const commits = listCommits(previousTag, upper);
  console.error(`Collected ${commits.length} commit(s).`);

  const [jiraTickets, prEvidence, availability] = await Promise.all([
    fetchJiraTickets(commits),
    fetchPullRequestsForCommits(commits, repo),
    Promise.resolve().then(() => collectCommandAvailability(upper, previousTag)),
  ]);
  console.error(`Enriched with ${jiraTickets.length} JIRA ticket(s).`);

  for (const warning of prEvidence.warnings) {
    console.error(warning);
  }

  const publishedChangelogUrl = buildChangelogUrl(repo, previousTag, releasedVersion);
  const reviewTargetRef =
    upper === 'HEAD'
      ? tryGit('rev-parse', '--verify', '--quiet', 'HEAD^{commit}') || releasedVersion
      : releasedVersion;
  const reviewChangelogUrl = buildChangelogUrl(repo, previousTag, reviewTargetRef);

  if (args.reviewOut) {
    writeFileSync(
      args.reviewOut,
      `${formatReviewSummary(reviewChangelogUrl, prEvidence.warnings)}\n`,
      'utf8',
    );
  }

  const editorialBrief = loadEditorialBrief();
  const prompt = buildPrompt({
    releasedVersion,
    commits,
    jiraTickets,
    availability,
    pullRequests: prEvidence.pullRequests,
    warnings: prEvidence.warnings,
    releaseOwnerNotes: process.env.RELEASE_OWNER_NOTES ?? '',
  });

  if (args.dryRun) {
    if (args.out) {
      console.error('Note: --out is ignored in --dry-run mode (prompt is written to stdout).');
    }
    process.stdout.write(`${editorialBrief}\n\n${prompt}\n`);
    return;
  }

  const apiKey = process.env.CLAUDE_CODE_API_KEY?.trim();
  if (!apiKey) {
    console.error('CLAUDE_CODE_API_KEY is required (use --dry-run to skip the API call).');
    process.exit(2);
  }
  const modelOverride = process.env.ANTHROPIC_MODEL?.trim() ?? '';
  const effectiveModel = modelOverride.length > 0 ? modelOverride : DEFAULT_MODEL;

  console.error(`Calling Anthropic (${effectiveModel})…`);
  const body = await callAnthropic(apiKey, effectiveModel, editorialBrief, prompt);
  const markdown = `${body}\n\n[Full changelog](${publishedChangelogUrl})`;

  process.stdout.write(`${markdown}\n`);
  if (args.out) {
    writeFileSync(args.out, `${markdown}\n`, 'utf8');
    console.error(`Wrote ${args.out}.`);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (err: unknown) {
    console.error(`\nFailed: ${describeError(err)}`);
    process.exit(1);
  }
}
