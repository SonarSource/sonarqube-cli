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
 *   bun .github/scripts/generate-release-notes.ts --tag 0.12.0.1512 --dry-run
 *
 * In CI (RELEASED_VERSION + CLAUDE_CODE_API_KEY set):
 *
 *   bun .github/scripts/generate-release-notes.ts --out release-notes.md
 *
 * The script:
 *   1. Resolves the previous release tag with `git describe`.
 *   2. Collects commit subjects between the previous tag and the released one
 *      (or HEAD when the release tag has not been pushed yet).
 *   3. Send two GitHub releases as style examples (hardcoded).
 *   4. Lists Alpha commands and options from the command tree so their changes are excluded,
 *      and diffs the public commands and options between the previous tag and this release.
 *   5. Extracts JIRA keys from commit subjects and fetches their title/description
 *      from the Atlassian REST API when JIRA_USER / JIRA_TOKEN are set.
 *   6. Sends a prompt to the Anthropic Messages API and writes the Markdown result.
 *
 * It speaks HTTPS directly and reuses only the CLI command tree from `src/`.
 */

import { execFileSync, execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCommandTree } from '@/commands/command-tree.ts';
import { type SonarCommand, SonarOption } from '@/core/commands/sonar-command.ts';
import { TerminalConsole } from '@/core/ui/terminal-console.ts';

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_API_VERSION = '2023-06-01';
const DEFAULT_MODEL = 'claude-sonnet-5-5';
const MAX_TOKENS = 8192;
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
const JIRA_KEY_REGEX = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const JIRA_DEFAULT_BASE_URL = 'https://sonarsource.atlassian.net';
// Bounded so a large release does not trip Jira rate limits.
const JIRA_FETCH_CONCURRENCY = 8;
const JIRA_DESCRIPTION_MAX_CHARS = 800;

interface CliArgs {
  out?: string;
  tag?: string;
  dryRun: boolean;
}

interface CommitEntry {
  sha: string;
  subject: string;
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
      'Usage: bun .github/scripts/generate-release-notes.ts [options]',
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
      '  GH_TOKEN            Forwarded to `gh release list`; usually set by GitHub Actions.',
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

function tryRunCmd(cmd: string): string {
  try {
    return execSync(cmd, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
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
  if (tryRunCmd(`git rev-parse --verify --quiet "${tag}^{commit}"`)) {
    return tag;
  }
  console.error(
    `Tag "${tag}" not found in local git; using HEAD as upper bound (pre-release mode).`,
  );
  return 'HEAD';
}

function resolvePreviousTag(upper: string): string | undefined {
  const prev = tryRunCmd(
    `git describe --tags --abbrev=0 --match "${RELEASE_TAG_GLOB}" "${upper}^"`,
  );
  return prev || undefined;
}

function listCommits(previousTag: string | undefined, endRef: string): CommitEntry[] {
  const range = previousTag ? `${previousTag}..${endRef}` : endRef;
  const output = tryRunCmd(`git log ${range} --no-merges --pretty=format:%h%x09%s`);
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

const RELEASE_NOTES_FORMAT_EXAMPLE = `\
# SonarQube CLI v0.7.0

This release introduces the \`sonar integrate git\` command for installing secrets \
pre-commit/pre-push git hook. Also it adds MCP configuration for \`sonar integrate claude\`.

## Features

* **\`sonar integrate git\`**: installs pre-commit and pre-push hooks that scan staged files for secrets before each commit or push
* **\`sonar integrate claude\`**: installs the secrets scanner when missing and configures the SonarQube MCP Server automatically
* **Authentication**: feature commands now require active authentication

## Bug Fixes

* **\`sonar integrate claude\`**: fixed the organization being resolved from the project context instead of auth, and fixed the Agentic Analysis hook installation

---

# SonarQube CLI v0.10.0

This release adds Linux ARM64 support and token validation in \`sonar auth status\`, \
and fixes SonarQube Cloud US region support.

## New Features & Enhancements

* **Platform Support:** Added support for Linux ARM64. Thanks to @mcfedr for the contribution!
* **\`sonar list issues\`:** Added the ability to filter by statuses and by severities simultaneously.
* **Agentic analysis:** Added a clear warning when no project is configured for SonarQube Agentic Analysis.

## Security & Authentication

* **\`sonar auth status\`:** Now checks whether the current token is valid and shows when the connection is sourced from environment variables.
* **Token generation:** Adjusted the token generation URL to support SonarQube Server 2026.2+.

## Bug Fixes

* **Hooks:** Fixed an issue to ensure pre-commit hooks are not duplicated.
* **SonarQube Cloud US Region Support:** Fixed an issue where Cloud API calls were hardcoded to the EU base URL, breaking SQC US environments, and properly added SQC US auth/mentions to the CLI help and README.

## Performance & Installation

* **Windows Installation:** Sped up \`install.ps1\` by silencing the progress bar.`;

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

function listAlphaSurface(): string[] {
  const tree = createCommandTree({ isAlphaEnabled: true, console: new TerminalConsole() });
  const entries: string[] = [];
  const visit = (command: SonarCommand, path: string): void => {
    for (const option of command.options) {
      if (option instanceof SonarOption && option.lifecycle.stage === 'alpha') {
        entries.push(`${path} ${option.long ?? option.flags}`);
      }
    }
    for (const child of command.commands as SonarCommand[]) {
      const childPath = `${path} ${child.name()}`;
      if (child.lifecycle.stage === 'alpha') {
        entries.push(childPath);
      } else {
        visit(child, childPath);
      }
    }
  };
  visit(tree, 'sonar');
  return entries;
}

/** Public commands and options at `ref`, read from the docs generator of that ref. */
function loadPublicSurface(ref: string): PublicSurface | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-surface-'));
  try {
    const archive = join(dir, 'source.tar');
    execFileSync('git', ['archive', '--format=tar', '-o', archive, ref], { stdio: 'ignore' });
    execFileSync('tar', ['-xf', 'source.tar'], { cwd: dir, stdio: 'ignore' });
    execFileSync('bun', ['ci'], { cwd: dir, stdio: 'ignore' });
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseDocsCommands(raw: unknown, ref: string): DocsCommand[] {
  const fail = (detail: string): never => {
    throw new DocsFormatError(
      `Unexpected docs/data/commands.json format at ${ref}: ${detail}. Update the surface diff in .github/scripts/generate-release-notes.ts to match build-scripts/docs/generate-docs.ts.`,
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

function computeSurfaceChanges(previousTag: string, upper: string): string[] | undefined {
  console.error(`Comparing public CLI surface ${previousTag} → ${upper}…`);
  const previous = loadPublicSurface(previousTag);
  const next = previous && loadPublicSurface(upper);
  return previous && next ? diffPublicSurface(previous, next) : undefined;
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
  alphaSurface: string[],
  surfaceChanges: string[] | undefined,
): string {
  const short = shortVersion(releasedVersion);
  const commitsText =
    commits.length === 0
      ? '(No commits found between the previous tag and this one.)'
      : commits.map((c) => `- ${c.subject} (${c.sha})`).join('\n');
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

  let surfaceText =
    '(Not available for this release. Infer removals and deprecations from the commits and tickets.)';
  if (surfaceChanges !== undefined) {
    surfaceText = surfaceChanges.length === 0 ? '(No changes.)' : surfaceChanges.join('\n');
  }

  return [
    'You are writing the GitHub release notes for the SonarQube CLI (`sonar`).',
    `The released version is **${short}** (full tag: \`${releasedVersion}\`).`,
    '',
    'Below are examples of previous release notes. Match their tone, structure, and level of detail exactly:',
    '',
    RELEASE_NOTES_FORMAT_EXAMPLE,
    '',
    'Below is the list of commits included in this release (subject and short SHA).',
    'PR numbers like `(#123)` already inside subjects must be preserved verbatim.',
    'Ignore release bookkeeping commits and pure-CI changes (e.g., "Prepare next development iteration", project version bumps, GitHub Actions version/SHA bumps in `.github/workflows/`, internal CI tooling updates) — these MUST NOT appear anywhere in the release notes.',
    '',
    commitsText,
    '',
    'Below are the JIRA tickets referenced by those commits, with their type, title, and description.',
    'Use them to write richer, user-facing entries when the commit subject alone is too terse,',
    'and to decide whether an item is a bug fix, a feature, or something else.',
    '',
    jiraText,
    '',
    'Below are the commands and options still in Alpha. They are hidden from users, so changes to them — including everything under an Alpha command — MUST NOT appear anywhere in the release notes:',
    '',
    alphaText,
    '',
    'Below are the public CLI surface changes, computed by comparing the commands and options users could see in the previous release with this one (Alpha and Private Beta excluded). This list is authoritative:',
    '',
    surfaceText,
    '',
    'Now produce the release notes as Markdown, following these rules:',
    `- Start with a single H1 heading: \`# SonarQube CLI v${short}\`.`,
    '- Optionally include a one-paragraph summary right after the heading when there is a clear theme.',
    '- **User-facing-only sections**: `## Features`, `## Bug Fixes`, `## Security`, `## Performance`, and any other themed `## ...` section MUST contain only items that an end user can observe, use, or benefit from immediately upon installing this release. A hidden or Alpha command, work-in-progress functionality behind an internal flag, a refactor, a dependency bump, a CI/tooling change, or any foundational scaffolding MUST NOT appear in the release notes.',
    '- **Litmus test for "user-facing"**: before including an item, answer: "If a user runs the same `sonar` commands they ran on the previous release, will they notice anything different — different output, a new flag/command/option available, a previously-failing flow that now succeeds, a noticeably faster operation, a different installed file/path, or any other directly observable change?" If the honest answer is no, the item is internal and MUST be omitted. Restructuring code without changing externally observable behavior — even if it "enables future work", "harmonizes" an area, or "makes things easier to add/maintain" — is not user-facing.',
    '- **Anti-patterns (omit these)**: any item whose value statement is one of "introduce/refactor X framework", "declarative framework for X", "use X framework for Y", "harmonize/consolidate/unify X", "make X easier to add/maintain/extend", "foundation/groundwork/scaffolding for X", "abstraction/interface/architecture for X", "internal restructuring of X". These describe DEVELOPER ergonomics, not USER value. Omit them even when the commit message or ticket summary sounds polished. Pay extra attention to integration/integrate, scanner, hook, and registry refactors — those often masquerade as features.',
    '- **Hidden commands rule**: if a commit/ticket adds or modifies a CLI command that is not yet exposed to users (e.g., marked hidden, behind a flag, or otherwise opt-in only), omit it. This includes every command and option in the Alpha list above.',
    '- **Suggested section names** (these are recommendations, not a fixed list — feel free to add, rename, or split sections when it improves readability): `## Features` for new user-facing functionality and enhancements, `## Bug Fixes` for user-facing fixes, `## Security`, `## Performance`, `## Installation`, `## Documentation`, etc. when they materially apply. Omit any section that would be empty.',
    '- **CLI surface changes**: when the surface list above is available, `## Removed` lists exactly its removed entries, grouped by command, and no other removal is mentioned anywhere. An entry the list marks as added is new to users even if commits describe earlier changes to it (it was in Alpha or Private Beta before): describe it as new and leave out that history. When the commits show that a removed and an added entry are a rename, describe them as one rename. List deprecations in a `## Deprecated` section with their replacement. Promotions (e.g. Beta → stable) may be mentioned in the relevant feature bullet.',
    '- **Product changes only**: omit foundational work, refactors, tests, dependency bumps, CI/build tooling, and anything else without a user-observable effect in this release. Never add a `## Miscellaneous` section or any other catch-all for internal work.',
    '- **Group by feature scope**: write one bullet per command or feature area, never one per commit or ticket. Merge every change to the same command (e.g., all `sonar init` changes) into a single bullet that names the command in bold and summarizes what changed. Split a command across bullets only when its changes belong in different sections (e.g., a feature and a bug fix).',
    '- **No generic claims**: every bullet and the summary paragraph must name the concrete command, flag, behavior, or platform they affect. Never write statements that could fit any release, such as "UI improvements", "various bug fixes", "performance improvements", "stability improvements", "dependency updates", or "internal refactors". If a change cannot be described concretely, omit it.',
    '- Keep entries short and user-facing.',
    '- Do not include internal ticket prefixes (e.g. `CLI-123`), implementation details, or commit SHAs in the output.',
    '- Output Markdown only — no preamble, no closing remarks, no code fences around the document.',
  ].join('\n');
}

async function callAnthropic(apiKey: string, model: string, prompt: string): Promise<string> {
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
        'Increase MAX_TOKENS or reduce JIRA_DESCRIPTION_MAX_CHARS.',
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

  const jiraTickets = await fetchJiraTickets(commits);
  console.error(`Enriched with ${jiraTickets.length} JIRA ticket(s).`);

  const alphaSurface = listAlphaSurface();
  console.error(`Found ${alphaSurface.length} Alpha command(s)/option(s) to exclude.`);

  const surfaceChanges = previousTag ? computeSurfaceChanges(previousTag, upper) : undefined;
  if (surfaceChanges !== undefined) {
    console.error(`Found ${surfaceChanges.length} public CLI surface change(s).`);
  }

  const prompt = buildPrompt(releasedVersion, commits, jiraTickets, alphaSurface, surfaceChanges);

  if (args.dryRun) {
    if (args.out) {
      console.error('Note: --out is ignored in --dry-run mode (prompt is written to stdout).');
    }
    process.stdout.write(`${prompt}\n`);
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
  const markdown = await callAnthropic(apiKey, effectiveModel, prompt);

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
