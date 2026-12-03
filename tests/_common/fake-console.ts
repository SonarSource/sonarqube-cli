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

import type { ColorFn, NoteOptions } from '@/core/ui/colors.ts';
import type {
  Console,
  MultiSelectOption,
  MultiSelectPromptOptions,
  OutputChannel,
  PhaseItem,
  PhaseOptions,
  SearchPromptOptions,
  SelectOption,
} from '@/core/ui/console.ts';
import { PromptResult } from '@/core/ui/prompt-result.ts';
import type { TreeNode, TreePromptOptions } from '@/core/ui/tree/tree-source.ts';

export interface UiCall {
  method: string;
  args: unknown[];
}

function findUiCall(
  recorded: readonly UiCall[],
  method: string,
  substring: string,
): UiCall | undefined {
  return recorded.find(
    (c) => c.method === method && typeof c.args[0] === 'string' && c.args[0].includes(substring),
  );
}

/** What a test types and picks in `searchPrompt`; `null` cancels, `pick` defaults to the first result. */
export type FakeSearchAnswer = { query: string; pick?: unknown } | null;

/** Labels from a root down to the node a test picks in `treePrompt`; `[]` picks the first root, `null` cancels. */
export type FakeTreeAnswer = { labels: string[] } | null;

/** One label path per node a test ticks in `treeMultiSelectPrompt`; `null` cancels. */
export type FakeTreeMultiAnswer = { paths: string[][] } | null;

async function walkTree<T>(options: TreePromptOptions<T>, path: string[]): Promise<T> {
  let level: TreeNode<T>[] = options.roots;
  let chosen: TreeNode<T> | undefined = options.roots.at(0);
  for (const [i, label] of path.entries()) {
    if (i > 0 && chosen) {
      level = chosen.children ?? (await options.loadChildren(chosen.value));
    }
    chosen = level.find((node) => node.label === label);
    if (chosen === undefined) {
      const labels = level.map((node) => node.label).join(', ');
      throw new Error(`No tree node labelled '${label}' among: ${labels}`);
    }
  }
  if (chosen === undefined) {
    throw new Error('The tree has no nodes to pick');
  }
  return chosen.value;
}

export class FakeConsole implements Console {
  readonly calls: UiCall[] = [];
  private readonly responses: unknown[] = [];
  private promptable = true;

  private columns = 80;

  setWidth(value: number): void {
    this.columns = value;
  }

  width(): number {
    return this.columns;
  }

  setCanPrompt(value: boolean): void {
    this.promptable = value;
  }

  textPromptResult(message: string): PromptResult<string> {
    return PromptResult.fromAnswer(this.textPrompt(message));
  }

  passwordPromptResult(message: string): PromptResult<string> {
    return PromptResult.fromAnswer(this.passwordPrompt(message));
  }

  confirmPromptResult(message: string, defaultValue: boolean): PromptResult<boolean> {
    return PromptResult.fromAnswer(this.confirmPrompt(message, defaultValue));
  }

  selectPromptResult<T>(message: string, options: SelectOption<T>[]): PromptResult<T> {
    return PromptResult.fromAnswer(this.selectPrompt(message, options));
  }

  searchPromptResult<T>(message: string, options: SearchPromptOptions<T>): PromptResult<T> {
    return PromptResult.fromAnswer(this.searchPrompt(message, options));
  }

  treePromptResult<T>(message: string, options: TreePromptOptions<T>): PromptResult<T> {
    return PromptResult.fromAnswer(this.treePrompt(message, options));
  }

  treeMultiSelectPromptResult<T>(
    message: string,
    options: TreePromptOptions<T>,
  ): PromptResult<T[]> {
    return PromptResult.fromAnswer(this.treeMultiSelectPrompt(message, options));
  }

  multiSelectPromptResult<T>(
    message: string,
    options: MultiSelectOption<T>[],
    loadMoreOpts?: MultiSelectPromptOptions<T>,
  ): PromptResult<T[]> {
    return PromptResult.fromAnswer(this.multiSelectPrompt(message, options, loadMoreOpts));
  }

  promptUntilValidResult(
    message: string,
    isValid: (value: string) => boolean,
    errorMessage: string,
  ): PromptResult<string> {
    return PromptResult.fromAnswer(this.promptUntilValid(message, isValid, errorMessage));
  }

  canPrompt(): boolean {
    return this.promptable;
  }

  unmeasured(): Console {
    return this;
  }

  /** What `userWaitMs()` reports; tests set it instead of waiting. */
  waitedMs = 0;

  userWaitMs(): number {
    return this.waitedMs;
  }

  measureWait<T>(wait: () => Promise<T>): Promise<T> {
    return wait();
  }

  /** Record a call under an arbitrary method name (progress widgets, etc.). */
  record(method: string, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }

  queueResponse(value: unknown): void {
    this.responses.push(value);
  }

  private dequeue<T>(fallback: T): T {
    if (this.responses.length > 0) {
      return this.responses.shift() as T;
    }
    return fallback;
  }

  findCall(method: string, substring: string): UiCall | undefined {
    return findUiCall(this.calls, method, substring);
  }

  info(message: string, _channel?: OutputChannel): void {
    this.record('info', message);
  }

  success(message: string): void {
    this.record('success', message);
  }

  discreetSuccess(message: string, _channel?: OutputChannel): void {
    this.record('discreetSuccess', message);
  }

  warn(message: string): void {
    this.record('warn', message);
  }

  error(message: string): void {
    this.record('error', message);
  }

  text(message: string, _color?: ColorFn, _channel?: OutputChannel): void {
    this.record('text', message);
  }

  print(message: string, _channel?: OutputChannel): void {
    this.record('print', message);
  }

  blank(): void {
    this.record('blank');
  }

  note(content: string | string[], title?: string, _opts?: NoteOptions): void {
    this.record('note', content, title);
  }

  phase(title: string, items: PhaseItem[], _opts?: PhaseOptions): void {
    this.record('phase', title, items);
  }

  intro(title: string, subtitle?: string): void {
    this.record('intro', title, subtitle);
  }

  outro(message: string, status?: 'success' | 'error', detail?: string): void {
    this.record('outro', message, status, detail);
  }

  async withSpinner<T>(
    message: string,
    task: () => Promise<T>,
    _channel?: OutputChannel,
  ): Promise<T> {
    this.record('spinner', message);
    return await task();
  }

  textPrompt(message: string): Promise<string | null> {
    const value = this.dequeue<string>('');
    this.record('textPrompt', message, value);
    return Promise.resolve(value);
  }

  passwordPrompt(message: string): Promise<string | null> {
    const value = this.dequeue<string>('');
    this.record('passwordPrompt', message, value);
    return Promise.resolve(value);
  }

  confirmPrompt(message: string, defaultValue: boolean): Promise<boolean | null> {
    const value = this.dequeue<boolean>(defaultValue);
    this.record('confirmPrompt', message, value);
    return Promise.resolve(value);
  }

  selectPrompt<T>(message: string, options: SelectOption<T>[]): Promise<T | null> {
    const value = this.dequeue<T | null>(options.length ? options[0].value : null);
    this.record('selectPrompt', message, value);
    return Promise.resolve(value);
  }

  /** Runs the real `search` with the queued query, so tests see exactly what the server is asked. */
  async searchPrompt<T>(message: string, options: SearchPromptOptions<T>): Promise<T | null> {
    const answer = this.dequeue<FakeSearchAnswer>({ query: '' });
    this.record('searchPrompt', message, answer);
    if (answer === null) {
      return null;
    }
    const { options: found } = await options.search(answer.query);
    if ('pick' in answer) {
      return answer.pick as T;
    }
    return found.length > 0 ? found[0].value : null;
  }

  /** Walks the queued label path from the roots, loading children through the real `loadChildren`. */
  async treePrompt<T>(message: string, options: TreePromptOptions<T>): Promise<T | null> {
    const answer = this.dequeue<FakeTreeAnswer>({ labels: [] });
    this.record('treePrompt', message, answer);
    if (answer === null) {
      return null;
    }
    return walkTree(options, answer.labels);
  }

  /** Walks each queued label path like {@link treePrompt} and returns every node reached. */
  async treeMultiSelectPrompt<T>(
    message: string,
    options: TreePromptOptions<T>,
  ): Promise<T[] | null> {
    const answer = this.dequeue<FakeTreeMultiAnswer>({ paths: [[]] });
    this.record('treeMultiSelectPrompt', message, answer);
    if (answer === null) {
      return null;
    }
    const values: T[] = [];
    for (const labels of answer.paths) {
      values.push(await walkTree(options, labels));
    }
    return values;
  }

  multiSelectPrompt<T>(
    message: string,
    _options: MultiSelectOption<T>[],
    _loadMoreOpts?: MultiSelectPromptOptions<T>,
  ): Promise<T[] | null> {
    const value = this.dequeue<T[] | null>([]);
    this.record('multiSelectPrompt', message, value);
    return Promise.resolve(value);
  }

  async promptUntilValid(
    message: string,
    isValid: (value: string) => boolean,
    errorMessage: string,
  ): Promise<string | null> {
    for (;;) {
      const value = await this.textPrompt(message);
      if (value === null) {
        return null;
      }
      if (isValid(value)) {
        return value;
      }
      this.print(errorMessage);
    }
  }

  pressEnterKeyPrompt(message: string): Promise<void> {
    this.record('pressAnyKeyPrompt', message);
    return Promise.resolve();
  }

  setFormattedOutputMode(_active: boolean): void {}

  isFormattedOutputMode(): boolean {
    return false;
  }

  getMessagesForFormattedOutput(): string[] {
    return [];
  }
}
