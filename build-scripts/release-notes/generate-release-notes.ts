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
 *   bun build-scripts/release-notes/generate-release-notes.ts --out release-notes.md
 *
 * The editorial brief (release-notes-brief.md) is the system prompt. The user message carries
 * the release evidence: commits, merged PRs, Jira tickets and release-owner context, plus the
 * Alpha commands to exclude and the public CLI surface diffed against the previous release.
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type CommitEntry, fetchPullRequestsForCommits } from './pr-evidence.ts';

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_API_VERSION = '2023-06-01';
const DEFAULT_MODEL = 'claude-sonnet-5-5';
const MAX_TOKENS = 16_384;
const EDITORIAL_BRIEF = readFileSync(
  new URL('./release-notes-brief.md', import.meta.url),
  'utf8',
).trim();
const ERROR_BODY_PREVIEW_CHARS = 500;
const JIRA_ERROR_BODY_PREVIEW_CHARS = 200;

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

// JIRA enrichment. Issue keys look like `CLI-123`, `CODEFIX-456`, etc.
const JIRA_KEY_REGEX = /\b(?!CVE-\d{4}-\d+\b)[A-Z][A-Z0-9]+-\d+\b/g;
const JIRA_DEFAULT_BASE_URL = 'https://sonarsource.atlassian.net';
// Bounded so a large release does not trip Jira rate limits.
const JIRA_FETCH_CONCURRENCY = 8;
const JIRA_DESCRIPTION_MAX_CHARS = 800;

interface CliArgs {
  out?: string;
  tag?: string;
  dryRun: boolean;
}

interface JiraParent {
  key: string;
  summary: string;
  issueType: string;
}

interface JiraTicket {
  key: string;
  summary: string;
  description: string;
  issueType: string;
  parent?: JiraParent;
}

interface SurfaceEntry {
  stage: string;
  replacement?: string | null;
  // Owning command for an option entry; undefined for commands.
  command?: string;
}

type PublicSurface = Map<string, SurfaceEntry>;

interface DocsCommand {
  fullName: string;
  stage: string;
  deprecation?: { replacement: string | null };
  options: {
    flags: string;
    long: string;
    stage?: string;
    deprecation?: { replacement: string | null };
  }[];
}

const EDITOR_BRIEF = readFileSync(
  new URL('./release-notes-editor.md', import.meta.url),
  'utf8',
).trim();
// The editor may shorten everything else; these sections are copied back from the draft.
const PRESERVED_SECTIONS = ['## Upgrade notes', '## Removed', '## Deprecated'];
const LIST_ALPHA_SCRIPT = fileURLToPath(new URL('./list-alpha.ts', import.meta.url));

/** A release extracted from git: its public surface and its Alpha commands, each when readable. */
interface ReleaseSnapshot {
  surface?: PublicSurface;
  alpha?: string[];
}

const PUBLIC_STAGES = new Set(['stable', 'beta', 'deprecated']);

/** `docs/data/commands.json` no longer matches what the surface diff expects; never falls back silently. */
class DocsFormatError extends Error {}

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
      '  --tag <tag>     Released version tag (overrides RELEASED_VERSION env).',
      '  --out <file>    Write the generated Markdown to this file.',
      '  --dry-run       Print the prompt without calling the Anthropic API.',
      '  -h, --help      Show this help message.',
      '',
      'Environment:',
      '  RELEASED_VERSION    Released version tag (e.g. 0.12.0.1512). Required without --tag.',
      '  CLAUDE_CODE_API_KEY Anthropic API key. Required unless --dry-run is set.',
      '  ANTHROPIC_MODEL     Override the model (default: ' + DEFAULT_MODEL + ').',
      '  GH_TOKEN            Passed to `gh api graphql`; usually set by GitHub Actions.',
      '  RELEASE_OWNER_NOTES Public release context the commits do not show (optional).',
      '  RELEASE_NOTES_REVIEW_FILE  Write the changelog link and unresolved notes here (optional).',
      '  RELEASE_NOTES_DRAFT_FILE   Write the draft before editing here (optional).',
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
      case '--out':
        args.out = argv[++i];
        if (!args.out) {
          console.error('--out requires a file path');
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

function extractJiraKeys(commits: CommitEntry[]): string[] {
  const set = new Set<string>();
  for (const c of commits) {
    const matches = c.subject.matchAll(JIRA_KEY_REGEX);
    for (const m of matches) set.add(m[0]);
  }
  return [...set];
}

async function fetchJiraTicket(
  baseUrl: string,
  authHeader: string,
  key: string,
): Promise<JiraTicket | null> {
  // Atlassian REST API v2 returns description as plain text (wiki markup),
  // which is much easier to feed into a prompt than the v3 ADF JSON.
  // `parent` gives the epic name, which helps group changes by feature.
  const url = `${baseUrl}/rest/api/2/issue/${encodeURIComponent(key)}?fields=summary,description,issuetype,parent`;
  const response = await fetch(url, {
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
        };
      };
    };
  };
  const summary = data.fields?.summary?.trim() ?? '';
  if (!summary) return null;
  let description = (data.fields?.description ?? '').toString().trim();
  if (description.length > JIRA_DESCRIPTION_MAX_CHARS) {
    description = description.slice(0, JIRA_DESCRIPTION_MAX_CHARS).trimEnd() + '…';
  }
  const parentRaw = data.fields?.parent;
  const parent: JiraParent | undefined = parentRaw?.key
    ? {
        key: parentRaw.key,
        summary: parentRaw.fields?.summary?.trim() ?? '',
        issueType: parentRaw.fields?.issuetype?.name?.trim() ?? '',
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

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function fetchJiraTickets(commits: CommitEntry[]): Promise<JiraTicket[]> {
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
  const credentials = `${user}:${token}`;
  const authHeader = `Basic ${Buffer.from(credentials).toString('base64')}`;
  const results = await mapWithConcurrency(keys, JIRA_FETCH_CONCURRENCY, (k) =>
    fetchJiraTicket(baseUrl, authHeader, k).catch((err: unknown) => {
      console.error(`  ${k}: error fetching, skipped: ${describeError(err)}`);
      return null;
    }),
  );
  return results.filter((t): t is JiraTicket => t !== null);
}

function runListAlpha(cwd: string, script: string): string[] {
  const output = execFileSync('bun', ['run', script], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const entries: unknown = JSON.parse(output);
  if (!Array.isArray(entries) || !entries.every((entry) => typeof entry === 'string')) {
    throw new Error('list-alpha.ts did not print a JSON array of strings');
  }
  return entries;
}

/** Extracts `ref` and reads its public surface (via its own docs generator) and its Alpha commands. */
function loadReleaseSnapshot(ref: string): ReleaseSnapshot {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-surface-'));
  try {
    const archive = join(dir, 'source.tar');
    execFileSync('git', ['archive', '--format=tar', '-o', archive, ref], { stdio: 'ignore' });
    execFileSync('tar', ['-xf', 'source.tar'], { cwd: dir, stdio: 'ignore' });
    execFileSync('bun', ['ci'], { cwd: dir, stdio: 'ignore' });
    return { surface: readPublicSurface(dir, ref), alpha: readAlpha(dir, ref) };
  } catch (err) {
    console.error(`Could not extract ${ref}: ${describeError(err)}`);
    return {};
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readPublicSurface(dir: string, ref: string): PublicSurface | undefined {
  try {
    execFileSync('bun', ['run', 'build-scripts/docs/generate-docs.ts'], {
      cwd: dir,
      stdio: 'ignore',
    });
    const raw: unknown = JSON.parse(readFileSync(join(dir, 'docs/data/commands.json'), 'utf-8'));
    return toPublicSurface(parseDocsCommands(raw, ref));
  } catch (err) {
    if (err instanceof DocsFormatError) throw err;
    console.error(`Could not read the public CLI surface at ${ref}: ${describeError(err)}`);
    return undefined;
  }
}

function readAlpha(dir: string, ref: string): string[] | undefined {
  try {
    const script = 'release-notes-list-alpha.ts';
    copyFileSync(LIST_ALPHA_SCRIPT, join(dir, script));
    return runListAlpha(dir, script);
  } catch (err) {
    console.error(`Could not list Alpha commands at ${ref}: ${describeError(err)}`);
    return undefined;
  }
}

function parseDocsCommands(raw: unknown, ref: string): DocsCommand[] {
  const fail = (detail: string): never => {
    throw new DocsFormatError(
      `Unexpected docs/data/commands.json format at ${ref}: ${detail}. Update the surface diff in build-scripts/release-notes/generate-release-notes.ts to match build-scripts/docs/generate-docs.ts.`,
    );
  };
  const commands = isRecord(raw) ? raw.commands : undefined;
  if (!Array.isArray(commands)) return fail('missing "commands" array');
  for (const [index, command] of commands.entries()) {
    const where = `commands[${index}]`;
    if (!isRecord(command)) return fail(`${where} is not an object`);
    if (typeof command.fullName !== 'string') fail(`${where}.fullName is not a string`);
    checkStage(command.stage, `${where}.stage`, fail);
    checkDeprecation(command.deprecation, `${where}.deprecation`, fail);
    if (!Array.isArray(command.options)) return fail(`${where}.options is not an array`);
    for (const [optionIndex, option] of command.options.entries()) {
      const optionWhere = `${where}.options[${optionIndex}]`;
      if (!isRecord(option)) return fail(`${optionWhere} is not an object`);
      if (typeof option.flags !== 'string' || typeof option.long !== 'string') {
        fail(`${optionWhere}.flags/long are not strings`);
      }
      if (option.stage !== undefined) checkStage(option.stage, `${optionWhere}.stage`, fail);
      checkDeprecation(option.deprecation, `${optionWhere}.deprecation`, fail);
    }
  }
  return commands as DocsCommand[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkStage(stage: unknown, where: string, fail: (detail: string) => never): void {
  if (typeof stage !== 'string' || !PUBLIC_STAGES.has(stage)) {
    fail(`${where} is ${JSON.stringify(stage)}, expected one of ${[...PUBLIC_STAGES].join(', ')}`);
  }
}

function checkDeprecation(
  deprecation: unknown,
  where: string,
  fail: (detail: string) => never,
): void {
  if (deprecation === undefined) return;
  const replacement = isRecord(deprecation) ? deprecation.replacement : undefined;
  if (replacement !== null && typeof replacement !== 'string') {
    fail(`${where}.replacement is neither a string nor null`);
  }
}

function toPublicSurface(commands: DocsCommand[]): PublicSurface {
  const surface: PublicSurface = new Map();
  for (const command of commands) {
    if (command.fullName === 'sonar') continue;
    surface.set(command.fullName, {
      stage: command.stage,
      replacement: command.deprecation?.replacement,
    });
    for (const option of command.options) {
      surface.set(`${command.fullName} ${option.long || option.flags}`, {
        stage: option.stage ?? 'stable',
        replacement: option.deprecation?.replacement,
        command: command.fullName,
      });
    }
  }
  return surface;
}

/** One line per user-visible change; options of an added or removed command are folded into it. */
function diffPublicSurface(previous: PublicSurface, next: PublicSurface): string[] {
  const changes: string[] = [];
  for (const [key, entry] of previous) {
    if (!next.has(key) && (entry.command === undefined || next.has(entry.command))) {
      changes.push(`- Removed: \`${key}\``);
    }
  }
  for (const [key, entry] of next) {
    const before = previous.get(key);
    if (before === undefined) {
      if (entry.command === undefined || previous.has(entry.command)) {
        changes.push(`- Added: \`${key}\``);
      }
    } else if (before.stage !== entry.stage) {
      changes.push(describeStageChange(key, before, entry));
    }
  }
  return changes;
}

function describeStageChange(key: string, before: SurfaceEntry, after: SurfaceEntry): string {
  if (after.stage !== 'deprecated') {
    return `- Stage changed: \`${key}\` ${before.stage} → ${after.stage}`;
  }
  return after.replacement
    ? `- Deprecated: \`${key}\` (replacement: \`${after.replacement}\`)`
    : `- Deprecated: \`${key}\` (no replacement)`;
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
  releasedVersion: string,
  commits: CommitEntry[],
  jiraTickets: JiraTicket[],
  evidence: Awaited<ReturnType<typeof fetchPullRequestsForCommits>>,
  alphaSurface: string[],
  surfaceChanges: string[] | undefined,
): string {
  const short = shortVersion(releasedVersion);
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
  const alphaText =
    alphaSurface.length === 0
      ? '(None.)'
      : alphaSurface.map((entry) => `- \`${entry}\``).join('\n');
  let surfaceText = '(Unavailable for this release.)';
  if (surfaceChanges !== undefined) {
    surfaceText = surfaceChanges.length === 0 ? '(No changes.)' : surfaceChanges.join('\n');
  }

  return [
    `Write GitHub release notes starting with # SonarQube CLI v${short}.`,
    `<commits>\n${commitsText}\n</commits>`,
    `<pull_requests>\n${evidence.pullRequests}\n</pull_requests>`,
    `<unresolved_evidence>\n${evidence.warnings.join('\n')}\n</unresolved_evidence>`,
    `<release_owner_context>\n${process.env.RELEASE_OWNER_NOTES || ''}\n</release_owner_context>`,
    `<jira_background>\n${jiraText}\n</jira_background>`,
    `<alpha_commands>\n${alphaText}\n</alpha_commands>`,
    `<cli_surface_changes>\n${surfaceText}\n</cli_surface_changes>`,
  ].join('\n\n');
}

async function callAnthropic(
  apiKey: string,
  model: string,
  system: string,
  prompt: string,
): Promise<string> {
  const response = await fetch(ANTHROPIC_API_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_API_VERSION,
    },
    body: JSON.stringify({
      model,
      max_tokens: MAX_TOKENS,
      system,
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
    parsed = JSON.parse(text);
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

/** Splits Markdown into its preamble (key '') and its `## ` sections, keyed by heading line. */
function splitSections(markdown: string): Map<string, string> {
  const sections = new Map<string, string>();
  let heading = '';
  let lines: string[] = [];
  for (const line of markdown.split('\n')) {
    if (line.startsWith('## ')) {
      sections.set(heading, lines.join('\n').trim());
      heading = line.trim();
      lines = [];
    } else {
      lines.push(line);
    }
  }
  sections.set(heading, lines.join('\n').trim());
  return sections;
}

function restorePreservedSections(edited: string, draft: string): string {
  const draftSections = splitSections(draft);
  const editedSections = splitSections(edited);
  for (const heading of PRESERVED_SECTIONS) {
    const original = draftSections.get(heading);
    if (original === undefined) {
      editedSections.delete(heading);
    } else {
      editedSections.set(heading, original);
    }
  }
  return [...editedSections]
    .map(([heading, text]) => (heading ? `${heading}\n\n${text}` : text))
    .filter(Boolean)
    .join('\n\n');
}

/** Shortens the draft in a second call; keeps the draft when the editor call fails. */
async function editDraft(apiKey: string, model: string, draft: string): Promise<string> {
  try {
    console.error('Editing the draft…');
    const edited = await callAnthropic(apiKey, model, EDITOR_BRIEF, draft);
    return restorePreservedSections(edited, draft);
  } catch (err) {
    console.error(
      `::warning::Editing the release notes failed; keeping the draft: ${describeError(err)}`,
    );
    return draft;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const releasedVersion = args.tag ?? process.env.RELEASED_VERSION;
  if (!releasedVersion) {
    console.error('Missing released version: pass --tag <tag> or set RELEASED_VERSION.');
    process.exit(2);
  }

  const upper = resolveUpperBound(releasedVersion);

  const previousTag = resolvePreviousTag(upper);
  if (previousTag) {
    console.error(`Using previous tag: ${previousTag}`);
  } else {
    console.error('No previous release tag found — using full history up to the upper bound.');
  }

  const commits = listCommits(previousTag, upper);
  console.error(`Collected ${commits.length} commit(s).`);

  const repo = process.env.GITHUB_REPOSITORY || 'SonarSource/sonarqube-cli';
  const [jiraTickets, evidence] = await Promise.all([
    fetchJiraTickets(commits),
    fetchPullRequestsForCommits(commits, repo),
  ]);
  console.error(`Enriched with ${jiraTickets.length} JIRA ticket(s).`);
  const publishedUrl = buildChangelogUrl(repo, previousTag, releasedVersion);
  const summary = process.env.RELEASE_NOTES_REVIEW_FILE;
  if (summary) {
    const reviewRef = upper === 'HEAD' ? tryGit('rev-parse', 'HEAD') : upper;
    const link = buildChangelogUrl(repo, previousTag, reviewRef);
    writeFileSync(
      summary,
      [`[Full changelog](${link})`, ...evidence.warnings.map((w) => `- ${w}`)].join('\n') + '\n',
    );
  }

  console.error(`Reading the CLI surface of ${upper}…`);
  const release = loadReleaseSnapshot(upper);
  let alphaSurface = release.alpha;
  if (alphaSurface === undefined) {
    console.error('Falling back to the Alpha commands of the current checkout.');
    alphaSurface = runListAlpha(process.cwd(), LIST_ALPHA_SCRIPT);
  }
  console.error(`Found ${alphaSurface.length} Alpha command(s)/option(s) to exclude.`);

  let surfaceChanges: string[] | undefined;
  if (previousTag && release.surface) {
    console.error(`Comparing public CLI surface ${previousTag} → ${upper}…`);
    const previous = loadReleaseSnapshot(previousTag).surface;
    surfaceChanges = previous && diffPublicSurface(previous, release.surface);
  }
  if (surfaceChanges !== undefined) {
    console.error(`Found ${surfaceChanges.length} public CLI surface change(s).`);
  }

  const prompt = buildPrompt(
    releasedVersion,
    commits,
    jiraTickets,
    evidence,
    alphaSurface,
    surfaceChanges,
  );

  if (args.dryRun) {
    if (args.out) {
      console.error('Note: --out is ignored in --dry-run mode (prompt is written to stdout).');
    }
    process.stdout.write(`${EDITORIAL_BRIEF}\n\n${prompt}\n`);
    return;
  }

  const apiKey = process.env.CLAUDE_CODE_API_KEY;
  if (!apiKey) {
    console.error('CLAUDE_CODE_API_KEY is required (use --dry-run to skip the API call).');
    process.exit(2);
  }
  const model = process.env.ANTHROPIC_MODEL?.trim() ?? '';
  const effectiveModel = model.length > 0 ? model : DEFAULT_MODEL;

  console.error(`Calling Anthropic (${effectiveModel})…`);
  const draft = await callAnthropic(apiKey, effectiveModel, EDITORIAL_BRIEF, prompt);
  const draftFile = process.env.RELEASE_NOTES_DRAFT_FILE;
  if (draftFile) writeFileSync(draftFile, `${draft}\n`, 'utf-8');
  const body = await editDraft(apiKey, effectiveModel, draft);
  const markdown = `${body}\n\n[Full changelog](${publishedUrl})`;

  process.stdout.write(`${markdown}\n`);
  if (args.out) {
    writeFileSync(args.out, `${markdown}\n`, 'utf-8');
    console.error(`Wrote ${args.out}.`);
  }
}

try {
  await main();
} catch (err) {
  console.error(`\nFailed: ${describeError(err)}`);
  process.exit(1);
}
