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

import { describe, expect, it } from 'bun:test';

import { absoluteCursorPath, workspaceRootToPath } from '@/commands/hook/cursor-payload.ts';

describe('Cursor paths', () => {
  it('strips the URI leading slash only from a Windows drive root', () => {
    expect(workspaceRootToPath('/c:/Users/tom/proj')).toBe('c:/Users/tom/proj');
    expect(workspaceRootToPath('/C:/Users/tom/proj')).toBe('C:/Users/tom/proj');
    expect(workspaceRootToPath('/home/tom/proj')).toBe('/home/tom/proj');
    expect(workspaceRootToPath(String.raw`c:\Users\tom\proj`)).toBe(String.raw`c:\Users\tom\proj`);
  });

  it('preserves POSIX filenames that look like Windows paths', () => {
    for (const path of ['/c:/project/file.ts', '/repo/a\\..\\b.ts']) {
      expect(absoluteCursorPath(path, 'linux')).toBe(path);
    }
  });

  it('validates absolute Cursor paths and rejects Windows drive-relative paths', () => {
    expect(absoluteCursorPath('/home/tom//proj/./a.ts', 'linux')).toBe('/home/tom/proj/a.ts');
    expect(absoluteCursorPath('/home/tom/../etc/passwd', 'linux')).toBeUndefined();
    expect(absoluteCursorPath('/c:/Users/tom/a.ts', 'win32')).toBe(String.raw`c:\Users\tom\a.ts`);
    expect(absoluteCursorPath(String.raw`\\server\share\a.ts`, 'win32')).toBeUndefined();
    expect(absoluteCursorPath('c:/a/../b.ts', 'win32')).toBeUndefined();
    expect(absoluteCursorPath('c:\\a\\..\\b.ts', 'win32')).toBeUndefined();
    expect(absoluteCursorPath('/foo/bar', 'win32')).toBeUndefined();
    expect(absoluteCursorPath(String.raw`\foo\bar`, 'win32')).toBeUndefined();
    expect(absoluteCursorPath(String.raw`c:rel\a.ts`, 'win32')).toBeUndefined();
  });

  it.each([null, undefined, 1, '', 'relative.ts', '/a\0b', '/a\nb', '/a\rb'])(
    'rejects malformed path %j',
    (path) => {
      expect(absoluteCursorPath(path)).toBeUndefined();
    },
  );
});
