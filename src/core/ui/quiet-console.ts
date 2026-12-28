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

import logger from '@/core/observability/logger.ts';

import type { ColorFn, NoteOptions } from './colors.ts';
import {
  type Console,
  type OutputChannel,
  type PhaseItem,
  type PhaseOptions,
  terminalWidth,
} from './console.ts';
import { PromptResult } from './prompt-result.ts';

function cancelledPrompt(): Promise<null> {
  return Promise.resolve(null);
}

function cancelledResult<T>(): PromptResult<T> {
  return PromptResult.fromAnswer<T>(cancelledPrompt());
}

export class QuietConsole implements Console {
  textPromptResult: Console['textPromptResult'] = cancelledResult;
  passwordPromptResult: Console['passwordPromptResult'] = cancelledResult;
  confirmPromptResult: Console['confirmPromptResult'] = cancelledResult;
  selectPromptResult: Console['selectPromptResult'] = cancelledResult;
  searchPromptResult: Console['searchPromptResult'] = cancelledResult;
  treePromptResult: Console['treePromptResult'] = cancelledResult;
  treeMultiSelectPromptResult: Console['treeMultiSelectPromptResult'] = cancelledResult;
  multiSelectPromptResult: Console['multiSelectPromptResult'] = cancelledResult;
  promptUntilValidResult: Console['promptUntilValidResult'] = cancelledResult;
  textPrompt: Console['textPrompt'] = cancelledPrompt;
  passwordPrompt: Console['passwordPrompt'] = cancelledPrompt;
  confirmPrompt: Console['confirmPrompt'] = cancelledPrompt;
  selectPrompt: Console['selectPrompt'] = cancelledPrompt;
  searchPrompt: Console['searchPrompt'] = cancelledPrompt;
  treePrompt: Console['treePrompt'] = cancelledPrompt;
  treeMultiSelectPrompt: Console['treeMultiSelectPrompt'] = cancelledPrompt;
  multiSelectPrompt: Console['multiSelectPrompt'] = cancelledPrompt;
  promptUntilValid: Console['promptUntilValid'] = cancelledPrompt;

  pressEnterKeyPrompt(_message: string): Promise<void> {
    return Promise.resolve();
  }

  canPrompt(): boolean {
    return false;
  }

  width(): number {
    return terminalWidth();
  }

  unmeasured(): Console {
    return this;
  }

  userWaitMs(): number {
    return 0;
  }

  measureWait<T>(wait: () => Promise<T>): Promise<T> {
    return wait();
  }

  private suppress(method: string, ...args: unknown[]): void {
    const level = method === 'warn' || method === 'error' ? method : 'debug';
    logger[level](`[quiet] ${method}`, ...args.filter((arg) => arg != null && arg !== ''));
  }

  info(message: string, _channel?: OutputChannel): void {
    this.suppress('info', message);
  }

  success(message: string): void {
    this.suppress('success', message);
  }

  discreetSuccess(message: string, _channel?: OutputChannel): void {
    this.suppress('discreetSuccess', message);
  }

  warn(message: string): void {
    this.suppress('warn', message);
  }

  error(message: string): void {
    this.suppress('error', message);
  }

  text(message: string, _color?: ColorFn, _channel?: OutputChannel): void {
    this.suppress('text', message);
  }

  print(message: string, _channel?: OutputChannel): void {
    this.suppress('print', message);
  }

  blank(): void {
    this.suppress('blank');
  }

  note(content: string | string[], title?: string, _opts?: NoteOptions): void {
    const lines = Array.isArray(content) ? content : content.split('\n');
    this.suppress('note', title, lines.join(' | '));
  }

  phase(title: string, items: PhaseItem[], _opts?: PhaseOptions): void {
    const rendered = items.map((item) => `${item.text} [${item.status}]`).join(' | ');
    this.suppress('phase', title, rendered);
  }

  intro(title: string, subtitle?: string): void {
    this.suppress('intro', title, subtitle);
  }

  outro(message: string, status?: 'success' | 'error', detail?: string): void {
    this.suppress('outro', message, status, detail);
  }

  withSpinner<T>(message: string, task: () => Promise<T>, _channel?: OutputChannel): Promise<T> {
    this.suppress('withSpinner', message);
    return task();
  }

  setFormattedOutputMode(active: boolean): void {
    this.suppress('setFormattedOutputMode', active);
  }

  isFormattedOutputMode(): boolean {
    return false;
  }

  getMessagesForFormattedOutput(): string[] {
    return [];
  }
}
