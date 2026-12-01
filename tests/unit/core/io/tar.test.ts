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

import { gzipSync } from 'node:zlib';

import { describe, expect, it } from 'bun:test';

import {
  extractFileFromTar,
  extractFileFromTarGz,
  readTarGzTree,
  readTarTree,
  TAR_BLOCK_SIZE,
  UnsafeTarArchiveError,
} from '@/core/io/tar.ts';

const NAME_LEN = 100;
const MODE_OFFSET = 100;
const SIZE_OFFSET = 124;
const TYPEFLAG_OFFSET = 156;
const CHECKSUM_OFFSET = 148;
const CHECKSUM_LEN = 8;
const PREFIX_OFFSET = 345;
const PREFIX_LEN = 155;
const SIZE_OCTAL_LEN = 11; // 12 bytes total: 11 octal digits + NUL
const CHECKSUM_OCTAL_LEN = 6; // 8 bytes total: 6 octal digits + NUL + space
const ASCII_SPACE = 0x20;
const TWO_DATA_BLOCK_SIZE = 700; // > 512 to force multi-block alignment
const FILL_BYTE = 0xab;

/**
 * Build a minimal valid USTAR file entry: 1 header block + N data blocks.
 * Returns the concatenated buffer (header + data, padded to 512-byte multiples).
 */
function buildTarEntry(name: string, content: Buffer, prefix?: string, typeflag = '0'): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE);
  header.write(name, 0, Math.min(name.length, NAME_LEN), 'utf-8');
  header.write('0000644\0', MODE_OFFSET, 'utf-8'); // file mode
  const sizeOctal = content.length.toString(8).padStart(SIZE_OCTAL_LEN, '0') + '\0';
  header.write(sizeOctal, SIZE_OFFSET, 'utf-8');
  header.write(typeflag, TYPEFLAG_OFFSET, 'utf-8');
  if (prefix) {
    header.write(prefix, PREFIX_OFFSET, Math.min(prefix.length, PREFIX_LEN), 'utf-8');
  }
  // Fill checksum field with spaces, then compute and write the checksum.
  for (let i = 0; i < CHECKSUM_LEN; i++) header[CHECKSUM_OFFSET + i] = ASCII_SPACE;
  let checksum = 0;
  for (const byte of header) checksum += byte;
  const checksumStr = checksum.toString(8).padStart(CHECKSUM_OCTAL_LEN, '0') + '\0 ';
  header.write(checksumStr, CHECKSUM_OFFSET, 'utf-8');

  const padded = Math.ceil(content.length / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
  const data = Buffer.alloc(padded);
  content.copy(data, 0);
  return Buffer.concat([header, data]);
}

function buildTarArchive(
  entries: Array<{ name: string; content: Buffer; prefix?: string; typeflag?: string }>,
): Buffer {
  const blocks = entries.map((e) => buildTarEntry(e.name, e.content, e.prefix, e.typeflag));
  const eof = Buffer.alloc(TAR_BLOCK_SIZE * 2); // two empty blocks per spec
  return Buffer.concat([...blocks, eof]);
}

describe('tar.extractFileFromTar', () => {
  it('returns the bytes of a regular-file entry matched by basename', () => {
    const tar = buildTarArchive([
      { name: 'LICENSE', content: Buffer.from('MIT', 'utf-8') },
      { name: 'sonar-context-augmentation', content: Buffer.from('binary-bytes', 'utf-8') },
      { name: 'LICENSE_THIRD_PARTY.txt', content: Buffer.from('third-party', 'utf-8') },
    ]);
    const bytes = extractFileFromTar(tar, 'sonar-context-augmentation');
    expect(bytes).not.toBeNull();
    expect(bytes!.toString('utf-8')).toBe('binary-bytes');
  });

  it('handles entries inside a top-level directory by matching the basename', () => {
    const tar = buildTarArchive([
      {
        name: 'sonar-context-augmentation-macos-arm64/sonar-context-augmentation',
        content: Buffer.from('inner-binary', 'utf-8'),
      },
    ]);
    const bytes = extractFileFromTar(tar, 'sonar-context-augmentation');
    expect(bytes).not.toBeNull();
    expect(bytes!.toString('utf-8')).toBe('inner-binary');
  });

  it('returns null when no entry matches', () => {
    const tar = buildTarArchive([{ name: 'README.md', content: Buffer.from('hello', 'utf-8') }]);
    expect(extractFileFromTar(tar, 'sonar-context-augmentation')).toBeNull();
  });

  it('extracts an entry stored with a USTAR prefix field (long filename)', () => {
    const tar = buildTarArchive([
      {
        name: 'sonar-context-augmentation',
        content: Buffer.from('binary-with-prefix', 'utf-8'),
        prefix: 'some/long/directory/path',
      },
    ]);
    const bytes = extractFileFromTar(tar, 'sonar-context-augmentation');
    expect(bytes).not.toBeNull();
    expect(bytes!.toString('utf-8')).toBe('binary-with-prefix');
  });

  it('rejects entries with path traversal in the prefix field', () => {
    const tar = buildTarArchive([
      {
        name: 'sonar-context-augmentation',
        content: Buffer.from('malicious', 'utf-8'),
        prefix: '../../..',
      },
    ]);
    expect(extractFileFromTar(tar, 'sonar-context-augmentation')).toBeNull();
  });

  it('rejects entries with an absolute path in the prefix field', () => {
    const tar = buildTarArchive([
      {
        name: 'sonar-context-augmentation',
        content: Buffer.from('malicious', 'utf-8'),
        prefix: '/absolute/path',
      },
    ]);
    expect(extractFileFromTar(tar, 'sonar-context-augmentation')).toBeNull();
  });

  it('respects 512-byte block alignment for entries whose size is not a multiple of 512', () => {
    const first = Buffer.alloc(TWO_DATA_BLOCK_SIZE, FILL_BYTE); // forces multi-block alignment
    const second = Buffer.from('target-bytes', 'utf-8');
    const tar = buildTarArchive([
      { name: 'a.bin', content: first },
      { name: 'target', content: second },
    ]);
    const bytes = extractFileFromTar(tar, 'target');
    expect(bytes).not.toBeNull();
    expect(bytes!.toString('utf-8')).toBe('target-bytes');
  });
});

describe('tar.extractFileFromTarGz', () => {
  it('gunzips and extracts in one call', () => {
    const tar = buildTarArchive([
      { name: 'sonar-context-augmentation.exe', content: Buffer.from('windows-binary', 'utf-8') },
    ]);
    const gz = gzipSync(tar);
    const bytes = extractFileFromTarGz(gz, 'sonar-context-augmentation.exe');
    expect(bytes).not.toBeNull();
    expect(bytes!.toString('utf-8')).toBe('windows-binary');
  });
});

const TREE_MAX_ENTRIES = 10;
const DIRECTORY = '5';
const SYMLINK = '2';
const HARD_LINK = '1';
const GNU_LONG_NAME = 'L';
const PAX_HEADER = 'x';
const CORRUPT_BYTE_OFFSET = 10;

describe('tar.readTarTree', () => {
  it('returns files and directories in archive order with normalized paths', () => {
    const tar = buildTarArchive([
      { name: 'skills/', content: Buffer.alloc(0), typeflag: DIRECTORY },
      { name: 'skills/a/SKILL.md', content: Buffer.from('skill', 'utf-8') },
      { name: 'plugin.json', content: Buffer.from('{}', 'utf-8'), prefix: '.cursor-plugin' },
    ]);
    expect(
      readTarTree(tar, TREE_MAX_ENTRIES).map(({ path, type, data }) => ({
        path,
        type,
        data: data.toString('utf-8'),
      })),
    ).toEqual([
      { path: 'skills', type: 'directory', data: '' },
      { path: 'skills/a/SKILL.md', type: 'file', data: 'skill' },
      { path: '.cursor-plugin/plugin.json', type: 'file', data: '{}' },
    ]);
  });

  it.each([
    ['symbolic link', { name: 'link', typeflag: SYMLINK }],
    ['hard link', { name: 'link', typeflag: HARD_LINK }],
    ['GNU long name', { name: '././@LongLink', typeflag: GNU_LONG_NAME }],
    ['pax header', { name: 'pax', typeflag: PAX_HEADER }],
    ['parent traversal', { name: '../escape' }],
    ['nested traversal', { name: 'skills/../../escape' }],
    ['absolute path', { name: '/etc/passwd' }],
    ['backslash path', { name: String.raw`skills\evil` }],
    ['drive path', { name: 'C:evil' }],
    ['empty segment', { name: 'skills//evil' }],
    ['dot segment', { name: './evil' }],
  ])('rejects a %s', (_label, entry) => {
    const tar = buildTarArchive([{ content: Buffer.from('x', 'utf-8'), ...entry }]);
    expect(() => readTarTree(tar, TREE_MAX_ENTRIES)).toThrow(UnsafeTarArchiveError);
  });

  it('rejects duplicate entries', () => {
    const tar = buildTarArchive([
      { name: 'a', content: Buffer.from('1', 'utf-8') },
      { name: 'a', content: Buffer.from('2', 'utf-8') },
    ]);
    expect(() => readTarTree(tar, TREE_MAX_ENTRIES)).toThrow('repeats entry a');
  });

  it('rejects more entries than the limit', () => {
    const tar = buildTarArchive([
      { name: 'a', content: Buffer.alloc(0) },
      { name: 'b', content: Buffer.alloc(0) },
    ]);
    expect(() => readTarTree(tar, 1)).toThrow('too many entries');
  });

  it('rejects a header whose checksum does not match', () => {
    const tar = buildTarArchive([{ name: 'a', content: Buffer.from('1', 'utf-8') }]);
    tar[CORRUPT_BYTE_OFFSET] = 'z'.charCodeAt(0);
    expect(() => readTarTree(tar, TREE_MAX_ENTRIES)).toThrow('corrupt');
  });

  it('rejects an archive without its end-of-archive blocks', () => {
    const entry = buildTarEntry('a', Buffer.from('1', 'utf-8'));
    expect(() => readTarTree(entry, TREE_MAX_ENTRIES)).toThrow('truncated');
  });
});

describe('tar.readTarGzTree', () => {
  it('reads a gzipped archive', () => {
    const tar = buildTarArchive([{ name: 'a', content: Buffer.from('1', 'utf-8') }]);
    const entries = readTarGzTree(gzipSync(tar), {
      maxArchiveBytes: tar.length,
      maxEntries: TREE_MAX_ENTRIES,
    });
    expect(entries.map((entry) => entry.path)).toEqual(['a']);
  });

  it('rejects an archive that expands beyond the size limit', () => {
    const tar = buildTarArchive([{ name: 'a', content: Buffer.alloc(TAR_BLOCK_SIZE * 4) }]);
    expect(() =>
      readTarGzTree(gzipSync(tar), {
        maxArchiveBytes: TAR_BLOCK_SIZE,
        maxEntries: TREE_MAX_ENTRIES,
      }),
    ).toThrow(UnsafeTarArchiveError);
  });

  it('rejects data that is not gzip', () => {
    expect(() =>
      readTarGzTree(Buffer.from('not gzip', 'utf-8'), {
        maxArchiveBytes: TAR_BLOCK_SIZE,
        maxEntries: TREE_MAX_ENTRIES,
      }),
    ).toThrow(UnsafeTarArchiveError);
  });
});
