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

// Minimal in-process tar reader. Extracts a single regular-file entry by basename
// from SonarSource binary archives, or reads a whole tree of files and directories
// with strict validation for agent plugin bundles.
// Implements the USTAR header layout (POSIX 1003.1-1988): 512-byte aligned
// blocks, octal-ASCII size at offset 124, typeflag at 156, prefix at 345.
//
// Limitations: GNU tar long-name extensions (typeflag 'L' / 'K') are NOT
// supported — the long-name payload would be misparsed as a header block and
// the following real entry would be skipped.

import { gunzipSync } from 'node:zlib';

export const TAR_BLOCK_SIZE = 512;
const TAR_NAME_LEN = 100;
const TAR_SIZE_OFFSET = 124;
const TAR_SIZE_LEN = 12;
const TAR_TYPEFLAG_OFFSET = 156;
const TAR_PREFIX_OFFSET = 345;
const TAR_PREFIX_LEN = 155;
const OCTAL_RADIX = 8;

/**
 * Extract a single regular-file entry from a gzipped tar archive by basename.
 * Returns null when no matching entry is found. Other entries are ignored.
 */
export function extractFileFromTarGz(gzipped: Buffer, entryBasename: string): Buffer | null {
  const tar = gunzipSync(gzipped);
  return extractFileFromTar(tar, entryBasename);
}

/**
 * Extract a single regular-file entry from an uncompressed tar archive by
 * basename. Exposed for testing.
 */
export function extractFileFromTar(tar: Buffer, entryBasename: string): Buffer | null {
  let offset = 0;
  while (offset + TAR_BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
    if (header.every((b) => b === 0)) {
      break;
    }
    const name = readNullTerminated(header, 0, TAR_NAME_LEN);
    const prefix = readNullTerminated(header, TAR_PREFIX_OFFSET, TAR_PREFIX_LEN);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const sizeStr = readNullTerminated(header, TAR_SIZE_OFFSET, TAR_SIZE_LEN).trim();
    const size = sizeStr ? Number.parseInt(sizeStr, OCTAL_RADIX) : 0;
    const typeflag = String.fromCodePoint(header[TAR_TYPEFLAG_OFFSET]);
    const isRegularFile = typeflag === '0' || typeflag === '\0';

    const dataStart = offset + TAR_BLOCK_SIZE;
    const dataEnd = dataStart + size;

    const hasTraversal =
      !fullName || fullName.startsWith('/') || fullName.split('/').includes('..');
    if (isRegularFile && !hasTraversal && basename(fullName) === entryBasename) {
      return Buffer.from(tar.subarray(dataStart, dataEnd));
    }

    offset = dataStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
  }
  return null;
}

const TAR_CHECKSUM_OFFSET = 148;
const TAR_CHECKSUM_LEN = 8;
const ASCII_SPACE = 0x20;
const TYPEFLAG_FILE = '0';
const TYPEFLAG_FILE_LEGACY = '\0';
const TYPEFLAG_DIRECTORY = '5';

export interface TarEntryLimits {
  /** Maximum decompressed archive size, which also bounds gzip expansion. */
  maxArchiveBytes: number;
  maxEntries: number;
}

export interface TarTreeEntry {
  /** Normalized relative POSIX path without a trailing slash. */
  path: string;
  type: 'file' | 'directory';
  data: Buffer;
}

export class UnsafeTarArchiveError extends Error {}

/**
 * Read every entry of a gzipped tar archive for extraction into a directory tree.
 * Only regular files and directories are accepted: links, devices, long-name and pax
 * extensions, absolute or escaping paths, duplicates, bad checksums, and archives above
 * the limits throw {@link UnsafeTarArchiveError} before anything is written.
 */
export function readTarGzTree(gzipped: Buffer, limits: TarEntryLimits): TarTreeEntry[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(gzipped, { maxOutputLength: limits.maxArchiveBytes });
  } catch {
    throw new UnsafeTarArchiveError('Archive is not valid gzip or exceeds the size limit.');
  }
  return readTarTree(tar, limits.maxEntries);
}

/** Uncompressed variant of {@link readTarGzTree}. Exposed for testing. */
export function readTarTree(tar: Buffer, maxEntries: number): TarTreeEntry[] {
  const entries: TarTreeEntry[] = [];
  const seen = new Set<string>();
  let offset = 0;
  while (offset + TAR_BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
    if (header.every((b) => b === 0)) return entries;
    if (!hasValidChecksum(header)) throw new UnsafeTarArchiveError('Archive header is corrupt.');

    const name = readNullTerminated(header, 0, TAR_NAME_LEN);
    const prefix = readNullTerminated(header, TAR_PREFIX_OFFSET, TAR_PREFIX_LEN);
    const typeflag = String.fromCodePoint(header[TAR_TYPEFLAG_OFFSET]);
    const sizeStr = readNullTerminated(header, TAR_SIZE_OFFSET, TAR_SIZE_LEN).trim();
    const size = sizeStr ? Number.parseInt(sizeStr, OCTAL_RADIX) : 0;
    const dataStart = offset + TAR_BLOCK_SIZE;
    if (!Number.isSafeInteger(size) || size < 0 || dataStart + size > tar.length) {
      throw new UnsafeTarArchiveError('Archive entry size is invalid.');
    }

    const isFile = typeflag === TYPEFLAG_FILE || typeflag === TYPEFLAG_FILE_LEGACY;
    if (!isFile && typeflag !== TYPEFLAG_DIRECTORY) {
      throw new UnsafeTarArchiveError('Archive contains an entry that is not a file or directory.');
    }
    const path = normalizeEntryPath(prefix ? `${prefix}/${name}` : name);
    if (seen.has(path)) throw new UnsafeTarArchiveError(`Archive repeats entry ${path}.`);
    seen.add(path);
    if (entries.length >= maxEntries)
      throw new UnsafeTarArchiveError('Archive has too many entries.');

    entries.push({
      path,
      type: isFile ? 'file' : 'directory',
      data: isFile ? Buffer.from(tar.subarray(dataStart, dataStart + size)) : Buffer.alloc(0),
    });
    offset = dataStart + Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
  }
  throw new UnsafeTarArchiveError('Archive is truncated.');
}

function normalizeEntryPath(raw: string): string {
  const trimmed = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  const segments = trimmed.split('/');
  const unsafe =
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    /^[A-Za-z]:/.test(trimmed) ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..');
  if (unsafe) throw new UnsafeTarArchiveError('Archive contains an unsafe path.');
  return trimmed;
}

function hasValidChecksum(header: Buffer): boolean {
  const stored = readNullTerminated(header, TAR_CHECKSUM_OFFSET, TAR_CHECKSUM_LEN).trim();
  if (!stored) return false;
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
    const inChecksumField = i >= TAR_CHECKSUM_OFFSET && i < TAR_CHECKSUM_OFFSET + TAR_CHECKSUM_LEN;
    sum += inChecksumField ? ASCII_SPACE : header[i];
  }
  return Number.parseInt(stored, OCTAL_RADIX) === sum;
}

function readNullTerminated(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? len : nul).toString('utf-8');
}

function basename(p: string): string {
  // tar entry names use forward slashes regardless of platform.
  const idx = p.lastIndexOf('/');
  return idx === -1 ? p : p.slice(idx + 1);
}
