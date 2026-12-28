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

import type { ColorFn, NoteOptions, StepStatus } from './colors.ts';
import type { PromptResult } from './prompt-result.ts';
import type { TreePromptOptions } from './tree/tree-source.ts';

const DEFAULT_TERMINAL_WIDTH = 80;

function positiveInteger(value: unknown): number | null {
  const columns = Math.floor(Number(value));
  return Number.isFinite(columns) && columns > 0 ? columns : null;
}

export function terminalWidth(): number {
  return (
    positiveInteger(process.env.COLUMNS || undefined) ??
    positiveInteger(process.stdout.columns) ??
    DEFAULT_TERMINAL_WIDTH
  );
}

export type OutputChannel = 'stdout' | 'stderr';

export interface PhaseItem {
  text: string;
  status: StepStatus;
  detail?: string;
  /** Optional bullet sub-list rendered under the item (e.g. edited file paths). */
  subItems?: string[];
}

export function phaseItem(
  text: string,
  status: StepStatus,
  detail?: string,
  subItems?: string[],
): PhaseItem {
  return { text, status, detail, subItems };
}

export interface PhaseOptions {
  titleColor?: ColorFn;
  iconColors?: Partial<Record<StepStatus, ColorFn>>;
  /** Skip the closing blank line: the next block opens with its own, so two phases would double it. */
  compact?: boolean;
}

export interface SelectOption<T> {
  value: T;
  label: string;
}

export interface SearchOption<T> {
  value: T;
  label: string;
  /** Secondary column shown dimmed next to the label (e.g. a project key). */
  detail?: string;
}

export interface SearchResults<T> {
  options: SearchOption<T>[];
  /** Number of matches on the backing store, which may exceed `options.length`. */
  total: number;
}

export interface SearchPromptOptions<T> {
  /** Runs once for the empty query and again, debounced, after each change. A rejection aborts the prompt and is rethrown. */
  search: (query: string) => Promise<SearchResults<T>>;
  /** Placeholder shown after the message, e.g. `type a name or key`. */
  hint?: string;
  /** Plural noun for the footer, e.g. `projects`. */
  noun?: string;
  /** Non-empty queries shorter than this are not searched. Defaults to 1. */
  minQueryLength?: number;
}

export interface MultiSelectOption<T> {
  value: T;
  label: string;
  /** Shown but not toggleable (e.g. a repo that's already imported) — rendered like an at-cap row. */
  disabled?: boolean;
}

export interface MultiSelectPromptOptions<T> {
  /** True while more options can be revealed (e.g. a paginated collection's `hasMore`). */
  hasMore?: () => boolean;
  /**
   * Reveal more options, returning (or resolving to) the full updated list (existing options
   * plus newly revealed ones). May return a `Promise` when revealing more requires a network
   * call (e.g. `RepositoryCollection.loadMore`) — the "Load more" row shows a loading indicator
   * while it's in flight.
   *
   * Selections are tracked by value identity (`===`), so values that were already present
   * before the reload must be `===`-stable or prior selections are lost.
   */
  onLoadMore?: () => MultiSelectOption<T>[] | Promise<MultiSelectOption<T>[]>;
  /** Max number of selections. Defaults to 20; pass `Infinity` for no cap. */
  maxSelected?: number;
  /**
   * True total option count, for the "N/total selected" counter. Defaults to the currently
   * revealed `options.length`, which undercounts while paginated options remain unrevealed —
   * pass this when the caller's backing collection knows the real total up front (e.g.
   * `RepositoryCollection.length`).
   */
  total?: () => number;
}

/**
 * Human-facing terminal I/O for the CLI (messages, notes, prompts, spinners).
 *
 * Production uses `TerminalConsole`. Unit tests inject `FakeConsole`.
 * Not Node's global `console`.
 *
 * Protocol JSON written by agent hooks (`process.stdout.write`) is out of scope.
 */
export interface Console {
  /**
   * True when a prompt can be answered: stdin is a terminal, or `SONARQUBE_CLI_MOCK_TTY` is set.
   * The prompts wait forever on piped or closed stdin, so callers must check this first.
   * Does not gate any prompt itself.
   */
  canPrompt(): boolean;

  /** Columns of the terminal: `COLUMNS`, else the stdout width, else 80. Always positive. */
  width(): number;

  /** Time spent waiting on the user so far, in whole milliseconds: prompts and `measureWait` steps. */
  userWaitMs(): number;

  /** Counts the time `wait` takes as time spent waiting on the user, for a wait that is not a prompt. */
  measureWait<T>(wait: () => Promise<T>): Promise<T>;

  /**
   * The same console, but nothing it waits for counts as time spent waiting on the user. For code
   * that already measures the wait it prompts during, so the time is not counted twice.
   */
  unmeasured(): Console;

  /**
   * Informational line with a cyan `ℹ` prefix.
   * Defaults to stdout. On stdout, participates in formatted-output buffering
   * (`setFormattedOutputMode`); stderr always writes through.
   */
  info(message: string, channel?: OutputChannel): void;

  /**
   * Prominent success on stdout with a green `✅` prefix.
   * Prefer {@link discreetSuccess} for quieter in-flow confirmations.
   * Participates in formatted-output buffering.
   */
  success(message: string): void;

  /**
   * Quiet success with a green `✓` prefix (less emphasis than {@link success}).
   * Defaults to stdout. On stdout, participates in formatted-output buffering;
   * stderr always writes through.
   */
  discreetSuccess(message: string, channel?: OutputChannel): void;

  /**
   * Warning on stderr with a yellow `⚠️` prefix.
   * Never buffered for formatted output.
   */
  warn(message: string): void;

  /**
   * Error on stderr with a red `❌` prefix.
   * Never buffered for formatted output.
   */
  error(message: string): void;

  /**
   * Human-readable line with no semantic icon. Optional color (TTY only).
   * Defaults to stdout. On stdout, participates in formatted-output buffering;
   * stderr always writes through.
   */
  text(message: string, color?: ColorFn, channel?: OutputChannel): void;

  /**
   * Raw line with no color or prefix — safe for piping.
   * Does not participate in formatted-output buffering.
   */
  print(message: string, channel?: OutputChannel): void;

  /**
   * Blank line separator. No-op in formatted-output mode and when stdout is not a TTY.
   */
  blank(): void;

  /**
   * Boxed note on stdout (TTY) or `[title]` plus lines (non-TTY).
   */
  note(content: string | string[], title?: string, opts?: NoteOptions): void;

  /**
   * Multi-step status list on stdout. TTY uses colored icons; non-TTY uses plain icons.
   */
  phase(title: string, items: PhaseItem[], opts?: PhaseOptions): void;

  /**
   * Command opening divider on stdout.
   */
  intro(title: string, subtitle?: string): void;

  /**
   * Command closing divider on stdout. `status` chooses ✅ vs ❌.
   */
  outro(message: string, status?: 'success' | 'error', detail?: string): void;

  /**
   * Run `task` with an animated spinner (TTY) or a `message...` line (non-TTY).
   * Shows ✓ on success and ✗ on failure. Defaults to stdout.
   */
  withSpinner<T>(message: string, task: () => Promise<T>, channel?: OutputChannel): Promise<T>;

  /**
   * Free-text prompt. Returns `null` if cancelled (Ctrl+C).
   */
  textPrompt(message: string): Promise<string | null>;

  /**
   * Masked password prompt. Returns `null` if cancelled (Ctrl+C).
   */
  passwordPrompt(message: string): Promise<string | null>;

  /**
   * Yes/No prompt. Returns `null` if cancelled (Ctrl+C).
   */
  confirmPrompt(message: string, defaultValue: boolean): Promise<boolean | null>;

  /**
   * Single-select prompt. Returns `null` if cancelled (Ctrl+C).
   */
  selectPrompt<T>(message: string, options: SelectOption<T>[]): Promise<T | null>;

  /**
   * Search-as-you-type single select: the list is re-queried through `options.search` while the
   * user types. Returns the chosen value, or `null` if cancelled (Esc or Ctrl+C).
   */
  searchPrompt<T>(message: string, options: SearchPromptOptions<T>): Promise<T | null>;

  /**
   * Single select over a tree whose nodes expand (→) and collapse (←) in place, loading children
   * lazily. Returns the chosen value, or `null` if cancelled (Esc or Ctrl+C).
   */
  treePrompt<T>(message: string, options: TreePromptOptions<T>): Promise<T | null>;

  /**
   * {@link treePrompt} where Tab ticks any number of nodes at any depth and Enter confirms.
   * Returns the ticked values (never empty), or `null` if cancelled (Esc or Ctrl+C).
   */
  treeMultiSelectPrompt<T>(message: string, options: TreePromptOptions<T>): Promise<T[] | null>;

  /**
   * Multi-select prompt. Space toggles, Enter confirms. Returns the selected values
   * (may be empty) or `null` if cancelled (Ctrl+C or `q`). Default cap is 20
   * (`loadMoreOpts.maxSelected`; pass `Infinity` for no cap). Disabled options are
   * shown but not toggleable.
   *
   * When `loadMoreOpts` is given, a "Load more..." row is appended while `hasMore()`
   * is true; Enter on that row calls `onLoadMore()` instead of submitting.
   */
  multiSelectPrompt<T>(
    message: string,
    options: MultiSelectOption<T>[],
    loadMoreOpts?: MultiSelectPromptOptions<T>,
  ): Promise<T[] | null>;

  /**
   * Repeat {@link textPrompt} until `isValid` passes. Prints `errorMessage` after each
   * invalid attempt. Returns `null` if cancelled.
   */
  promptUntilValid(
    message: string,
    isValid: (value: string) => boolean,
    errorMessage: string,
  ): Promise<string | null>;

  // The `…Result` prompts are the same prompts, with a cancellation as an error instead of `null`.
  // A caller that ends on cancel names it: `.onCancellation('Login cancelled').orThrow()`.

  textPromptResult(message: string): PromptResult<string>;

  passwordPromptResult(message: string): PromptResult<string>;

  confirmPromptResult(message: string, defaultValue: boolean): PromptResult<boolean>;

  selectPromptResult<T>(message: string, options: SelectOption<T>[]): PromptResult<T>;

  searchPromptResult<T>(message: string, options: SearchPromptOptions<T>): PromptResult<T>;

  treePromptResult<T>(message: string, options: TreePromptOptions<T>): PromptResult<T>;

  treeMultiSelectPromptResult<T>(message: string, options: TreePromptOptions<T>): PromptResult<T[]>;

  multiSelectPromptResult<T>(
    message: string,
    options: MultiSelectOption<T>[],
    loadMoreOpts?: MultiSelectPromptOptions<T>,
  ): PromptResult<T[]>;

  promptUntilValidResult(
    message: string,
    isValid: (value: string) => boolean,
    errorMessage: string,
  ): PromptResult<string>;

  /**
   * Press-Enter-to-continue. Skipped in CI or when stdin is not a TTY.
   */
  pressEnterKeyPrompt(message: string): Promise<void>;

  /**
   * When active, stdout messages (`info`, `success`, `discreetSuccess`, `text`) are
   * collected instead of printed, for JSON/TOON command output. Disabling clears
   * the buffer. stderr (`warn`, `error`) is never affected.
   */
  setFormattedOutputMode(active: boolean): void;

  /** True when stdout messages are buffered for machine-readable command output. */
  isFormattedOutputMode(): boolean;

  /** Messages collected since the last `setFormattedOutputMode(true)` call. */
  getMessagesForFormattedOutput(): string[];
}
