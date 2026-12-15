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
 *   bun build-scripts/release-notes/generate-release-notes.ts --tag 0.12.0.1512 --dry-run
 *
 * In CI (RELEASED_VERSION + CLAUDE_CODE_API_KEY set):
 *
 *   bun build-scripts/release-notes/generate-release-notes.ts --out-dir .
 *
 * The editorial brief (release-notes-brief.md) is the system prompt. The user message carries
 * the release evidence: commits, merged PRs, Jira tickets and release-owner context, plus the
 * Alpha and Private Beta commands to exclude and the public CLI surface diffed against the previous release.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { callAnthropic } from './anthropic.ts';
import { diffPublicSurface, loadReleaseSnapshot, type SurfaceChange } from './cli-surface.ts';
import { describeError } from './describe-error.ts';
import { editDraft } from './edit-draft.ts';
import {
  fetchJiraTickets,
  JIRA_DEFAULT_BASE_URL,
  type JiraConfig,
  type JiraParent,
  type JiraTicket,
} from './jira.ts';
import {
  type CommitEntry,
  fetchPullRequestsForCommits,
  type PullRequestEvidence,
} from './pr-evidence.ts';

const DEFAULT_MODEL = 'claude-sonnet-5-5';
const EDITORIAL_BRIEF = readFileSync(
  new URL('./release-notes-brief.md', import.meta.url),
  'utf8',
).trim();

// MAJOR.MINOR.PATCH — number of segments we keep for the user-facing short version.
const SHORT_VERSION_SEGMENT_COUNT = 3;

// MAJOR.MINOR.PATCH.BUILD — our release tag format. The fifth tag
// "testTom" and similar stray tags do not match this glob.
const RELEASE_TAG_GLOB = '[0-9]*.[0-9]*.[0-9]*.[0-9]*';

// Commit subjects that should not be considered changes from a user perspective.
const COMMIT_NOISE_PATTERNS: RegExp[] = [
  /^Prepare next development iteration\b/i,
  /^Bump (?:project )?version\b/i,
  /^Prepare release\b/i,
  /^\[Release]/i,
];

interface CliArgs {
  outDir?: string;
  tag?: string;
  dryRun: boolean;
}

interface Config {
  releasedVersion: string;
  repo: string;
  releaseOwnerNotes: string;
  jira?: JiraConfig;
  apiKey?: string;
  model: string;
}

const NOTES_FILE = 'release-notes.md';
const DRAFT_FILE = 'release-notes-draft.md';
const REVIEW_FILE = 'release-notes-review.md';

function printUsageAndExit(code: number): never {
  console.error(
    [
      'Usage: bun build-scripts/release-notes/generate-release-notes.ts [options]',
      '',
      'Options:',
      '  --tag <tag>     Released version tag (overrides RELEASED_VERSION env).',
      '  --out-dir <dir> Write ' + NOTES_FILE + ', the draft before editing (' + DRAFT_FILE + ')',
      '                  and the changelog link with unresolved notes (' + REVIEW_FILE + ') here.',
      '  --dry-run       Print the prompt without calling the Anthropic API.',
      '  -h, --help      Show this help message.',
      '',
      'Environment:',
      '  RELEASED_VERSION    Released version tag (e.g. 0.12.0.1512). Required without --tag.',
      '  CLAUDE_CODE_API_KEY Anthropic API key. Required unless --dry-run is set.',
      '  ANTHROPIC_MODEL     Override the model (default: ' + DEFAULT_MODEL + ').',
      '  GH_TOKEN            Passed to `gh api graphql`; usually set by GitHub Actions.',
      '  RELEASE_OWNER_NOTES Public release context the commits do not show (optional).',
      '  JIRA_USER           JIRA account email for fetching ticket context (optional).',
      '  JIRA_TOKEN          JIRA API token paired with JIRA_USER (optional).',
      '  JIRA_BASE_URL       Override the JIRA base URL (default: ' + JIRA_DEFAULT_BASE_URL + ').',
    ].join('\n'),
  );
  process.exit(code);
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--out-dir':
        args.outDir = argv[++i];
        if (!args.outDir) {
          console.error('--out-dir requires a directory');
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

function shortVersion(tag: string): string {
  const parts = tag.split('.');
  return parts.length < SHORT_VERSION_SEGMENT_COUNT
    ? tag
    : parts.slice(0, SHORT_VERSION_SEGMENT_COUNT).join('.');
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

function buildChangelogUrl(
  repo: string,
  previousTag: string | undefined,
  targetRef: string,
): string {
  const base = `https://github.com/${repo}`;
  return previousTag
    ? `${base}/compare/${previousTag}...${targetRef}`
    : `${base}/commits/${targetRef}`;
}

function renderParentLine(parent: JiraParent | undefined): string {
  if (!parent) {
    return '';
  }
  const typePart = parent.issueType ? ` (${parent.issueType})` : '';
  const summary = parent.summary || '(no summary)';
  return `\n_Parent epic ${parent.key}${typePart}: ${summary}_`;
}

function buildPrompt(
  config: Config,
  commits: CommitEntry[],
  jiraTickets: JiraTicket[],
  evidence: PullRequestEvidence,
  privateCommands: string[],
  surfaceChanges: SurfaceChange[] | undefined,
): string {
  const short = shortVersion(config.releasedVersion);
  const commitsText =
    commits.length === 0
      ? '(No commits found between the previous tag and this one.)'
      : commits.map((c) => `- ${c.subject} (${c.sha.slice(0, 7)})`).join('\n');
  const jiraText =
    jiraTickets.length === 0
      ? '(No JIRA tickets resolved for this release.)'
      : jiraTickets
          .map((t) => {
            const issueTypePart = t.issueType ? ` (${t.issueType})` : '';
            const header = `### ${t.key}${issueTypePart}: ${t.summary}`;
            const parentLine = renderParentLine(t.parent);
            const body = t.description ? `\n\n${t.description}` : '';
            return `${header}${parentLine}${body}`;
          })
          .join('\n\n');
  const privateText =
    privateCommands.length === 0
      ? '(None.)'
      : privateCommands.map((entry) => `- \`${entry}\``).join('\n');
  let surfaceText = '(Unavailable: no previous release to compare with.)';
  if (surfaceChanges !== undefined) {
    surfaceText =
      surfaceChanges.length === 0
        ? '(No changes.)'
        : surfaceChanges.map((change) => change.line).join('\n');
  }

  return [
    `Write GitHub release notes starting with # SonarQube CLI v${short}.`,
    `<commits>\n${commitsText}\n</commits>`,
    `<pull_requests>\n${evidence.pullRequests}\n</pull_requests>`,
    `<unresolved_evidence>\n${evidence.warnings.join('\n')}\n</unresolved_evidence>`,
    `<release_owner_context>\n${config.releaseOwnerNotes}\n</release_owner_context>`,
    `<jira_background>\n${jiraText}\n</jira_background>`,
    `<private_commands>\n${privateText}\n</private_commands>`,
    `<cli_surface_changes>\n${surfaceText}\n</cli_surface_changes>`,
  ].join('\n\n');
}

function readConfig(args: CliArgs): Config {
  const releasedVersion = args.tag ?? process.env.RELEASED_VERSION;
  if (!releasedVersion) {
    console.error('Missing released version: pass --tag <tag> or set RELEASED_VERSION.');
    process.exit(2);
  }
  const jiraUser = process.env.JIRA_USER?.trim();
  const jiraToken = process.env.JIRA_TOKEN?.trim();
  return {
    releasedVersion,
    repo: process.env.GITHUB_REPOSITORY || 'SonarSource/sonarqube-cli',
    releaseOwnerNotes: process.env.RELEASE_OWNER_NOTES ?? '',
    jira:
      jiraUser && jiraToken
        ? {
            baseUrl: process.env.JIRA_BASE_URL?.trim() || JIRA_DEFAULT_BASE_URL,
            authHeader: `Basic ${Buffer.from(`${jiraUser}:${jiraToken}`).toString('base64')}`,
          }
        : undefined,
    apiKey: process.env.CLAUDE_CODE_API_KEY,
    model: process.env.ANTHROPIC_MODEL?.trim() || DEFAULT_MODEL,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = readConfig(args);
  const { releasedVersion, repo } = config;

  const upper = resolveUpperBound(releasedVersion);

  const previousTag = resolvePreviousTag(upper);
  if (previousTag) {
    console.error(`Using previous tag: ${previousTag}`);
  } else {
    console.error('No previous release tag found — using full history up to the upper bound.');
  }

  const commits = listCommits(previousTag, upper);
  console.error(`Collected ${commits.length} commit(s).`);

  const [jiraTickets, evidence] = await Promise.all([
    fetchJiraTickets(commits, config.jira),
    fetchPullRequestsForCommits(commits, repo),
  ]);
  console.error(`Enriched with ${jiraTickets.length} JIRA ticket(s).`);
  const publishedChangelogUrl = buildChangelogUrl(repo, previousTag, releasedVersion);
  if (args.outDir) {
    // The release tag does not exist before publishing, so the reviewer's link compares up to the commit.
    const reviewRef = upper === 'HEAD' ? tryGit('rev-parse', 'HEAD') : upper;
    const reviewChangelogUrl = buildChangelogUrl(repo, previousTag, reviewRef);
    const review = [
      `[Full changelog](${reviewChangelogUrl})`,
      ...evidence.warnings.map((w) => `- ${w}`),
    ];
    writeOutput(args.outDir, REVIEW_FILE, review.join('\n'));
  }

  console.error(`Reading the CLI surface of ${upper}…`);
  const release = loadReleaseSnapshot(upper);
  console.error(
    `Found ${release.privateCommands.length} Alpha or Private Beta command(s)/option(s) to exclude.`,
  );

  let surfaceChanges: SurfaceChange[] | undefined;
  if (previousTag) {
    console.error(`Comparing public CLI surface ${previousTag} → ${upper}…`);
    const previous = loadReleaseSnapshot(previousTag).surface;
    surfaceChanges = diffPublicSurface(previous, release.surface);
    console.error(`Found ${surfaceChanges.length} public CLI surface change(s).`);
  }

  const prompt = buildPrompt(
    config,
    commits,
    jiraTickets,
    evidence,
    release.privateCommands,
    surfaceChanges,
  );

  if (args.dryRun) {
    if (args.outDir) {
      console.error(
        `Note: ${NOTES_FILE} is not written in --dry-run mode (prompt is written to stdout).`,
      );
    }
    process.stdout.write(`${EDITORIAL_BRIEF}\n\n${prompt}\n`);
    return;
  }

  const { apiKey, model } = config;
  if (!apiKey) {
    console.error('CLAUDE_CODE_API_KEY is required (use --dry-run to skip the API call).');
    process.exit(2);
  }

  console.error(`Calling Anthropic (${model})…`);
  const draft = await callAnthropic(apiKey, model, EDITORIAL_BRIEF, prompt);
  if (args.outDir) writeOutput(args.outDir, DRAFT_FILE, draft);
  const mustMention = (surfaceChanges ?? []).flatMap((change) =>
    change.mustMention ? [change.mustMention] : [],
  );
  const body = await editDraft(apiKey, model, draft, mustMention);
  const markdown = `${body}\n\n[Full changelog](${publishedChangelogUrl})`;

  process.stdout.write(`${markdown}\n`);
  if (args.outDir) writeOutput(args.outDir, NOTES_FILE, markdown);
}

function writeOutput(outDir: string, name: string, content: string): void {
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, name);
  writeFileSync(path, `${content}\n`, 'utf-8');
  console.error(`Wrote ${path}.`);
}

try {
  await main();
} catch (err) {
  console.error(`\nFailed: ${describeError(err)}`);
  process.exit(1);
}
