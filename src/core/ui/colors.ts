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

// Color palette and TTY detection

import pc from 'picocolors';

export type ColorFn = (text: string) => string;

export type StepStatus =
  | 'done' // ✓  green
  | 'running' // →  cyan
  | 'failed' // ✗  red
  | 'skipped' // ⏭  dim
  | 'warn' // ⚠  yellow
  | 'pending' // ○  dim
  | 'info'; // ℹ  cyan

export interface NoteOptions {
  wrap?: boolean;
  borderColor?: ColorFn;
  titleColor?: ColorFn;
  contentColor?: ColorFn;
}

// When stdout is not a TTY (piped), all color functions become identity
export const isTTY = process.stdout.isTTY;

// Matches SGR (color/style) escape sequences emitted by picocolors so callers
// can measure the visible width of a styled string.
const ANSI_SGR_PATTERN = /\x1b\[[0-9;]*m/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_SGR_PATTERN, '');
}

export function visibleLength(s: string): number {
  return stripAnsi(s).length;
}

function c(fn: (s: string) => string): ColorFn {
  return (s: string) => (isTTY ? fn(s) : s);
}

const PURPLE = 135; // #AF5FFF
const SOFT_BLUE = 69; // #5F87FF
const ORANGE = 209; // #FF875F

function ansi256(n: number): ColorFn {
  return (s: string) => (isTTY && pc.isColorSupported ? `\x1b[38;5;${n}m${s}\x1b[0m` : s);
}

export const green = c(pc.green);
export const red = c(pc.red);
export const yellow = c(pc.yellow);
export const cyan = c(pc.cyan);
export const gray = c(pc.gray);
export const bold = c(pc.bold);
export const dim = c(pc.dim);
export const underline = c(pc.underline);
export const white = c(pc.white);
export const blue = c(pc.blue);
export const softBlue = ansi256(SOFT_BLUE);
export const purple = ansi256(PURPLE);
export const orange = ansi256(ORANGE);

export const STATUS_COLORS: Record<StepStatus, ColorFn> = {
  done: green,
  running: cyan,
  failed: red,
  skipped: dim,
  warn: yellow,
  pending: dim,
  info: cyan,
};

export const NOTE_STYLES: Record<'success' | 'error' | 'warn', NoteOptions> = {
  success: { borderColor: green, titleColor: green, contentColor: dim },
  error: { borderColor: red, titleColor: red, contentColor: dim },
  warn: { borderColor: yellow, titleColor: yellow, contentColor: dim },
};

export const STATUS_ICONS: Record<StepStatus, string> = {
  done: '✓',
  running: '→',
  failed: '✗',
  skipped: '⏭',
  warn: '⚠',
  pending: '○',
  info: 'ℹ',
};
