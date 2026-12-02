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

// Builds gzipped USTAR archives for tests, including entry types a safe extractor must reject.

import { gzipSync } from 'node:zlib';

const BLOCK_SIZE = 512;
const USTAR = {
  name: { offset: 0, length: 100 },
  mode: { offset: 100, length: 8 },
  size: { offset: 124, length: 12 },
  checksum: { offset: 148, length: 8 },
  typeflag: { offset: 156, length: 1 },
  linkname: { offset: 157, length: 100 },
  magic: { offset: 257, length: 6 },
};
const TYPEFLAGS = { file: '0', directory: '5', symlink: '2' } as const;
const DIRECTORY_MODE = 0o755;
const FILE_MODE = 0o644;

export interface TarFixtureEntry {
  path: string;
  content?: string;
  type?: keyof typeof TYPEFLAGS;
  linkTarget?: string;
}

function header(entry: TarFixtureEntry, size: number): Buffer {
  const buf = Buffer.alloc(BLOCK_SIZE);
  const write = (field: { offset: number; length: number }, value: string) =>
    buf.write(value, field.offset, field.length, 'utf-8');
  const octal = (value: number, field: { length: number }) =>
    `${value.toString(8).padStart(field.length - 1, '0')}\0`;
  write(USTAR.name, entry.path);
  write(USTAR.mode, octal(entry.type === 'directory' ? DIRECTORY_MODE : FILE_MODE, USTAR.mode));
  write(USTAR.size, octal(size, USTAR.size));
  write(USTAR.typeflag, TYPEFLAGS[entry.type ?? 'file']);
  if (entry.linkTarget) write(USTAR.linkname, entry.linkTarget);
  write(USTAR.magic, 'ustar\0');
  write(USTAR.checksum, ' '.repeat(USTAR.checksum.length));
  let sum = 0;
  for (const byte of buf) sum += byte;
  write(USTAR.checksum, `${sum.toString(8).padStart(USTAR.checksum.length - 2, '0')}\0 `);
  return buf;
}

export function buildTarGz(entries: TarFixtureEntry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const isFile = (entry.type ?? 'file') === 'file';
    const data = Buffer.from(isFile ? (entry.content ?? '') : '');
    chunks.push(header(entry, data.length), data);
    chunks.push(Buffer.alloc((BLOCK_SIZE - (data.length % BLOCK_SIZE)) % BLOCK_SIZE));
  }
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2));
  return gzipSync(Buffer.concat(chunks));
}
