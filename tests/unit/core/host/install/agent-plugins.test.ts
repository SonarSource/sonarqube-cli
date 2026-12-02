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

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { createMessage, generateKey, readPrivateKey, sign } from 'openpgp';

import {
  buildAgentPluginsDownloadUrl,
  ensureAgentPluginsBundle,
  type PinnedAgentPluginsBundle,
} from '@/core/host/install/agent-plugins.ts';

import { buildTarGz, type TarFixtureEntry } from '../../../../_common/tar-fixture.ts';

const VERSION = '2.8.0.42';
const NEXT_VERSION = '2.9.0.57';

function bundle(manifestVersion: string, extra: TarFixtureEntry[] = []): Buffer {
  return buildTarGz([
    {
      path: 'plugin.json',
      content: JSON.stringify({ name: 'sonarqube', version: manifestVersion }),
    },
    {
      path: '.claude-plugin/marketplace.json',
      content: JSON.stringify({ name: 'sonar', plugins: [{ name: 'sonarqube', source: './' }] }),
    },
    { path: 'skills/sonar-analyze/SKILL.md', content: `# Analyze ${manifestVersion}\n` },
    ...extra,
  ]);
}

async function failureMessage(attempt: Promise<unknown>): Promise<string> {
  try {
    await attempt;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('Expected the plugin bundle installation to fail');
}

describe('ensureAgentPluginsBundle', () => {
  let signingKey: string;
  let publicKey: string;
  let otherSigningKey: string;
  let parent: string;
  let root: string;
  let served: Map<string, Buffer | string>;
  let downloads: string[];

  async function detachedSignature(data: Buffer, armoredKey: string): Promise<string> {
    const message = await createMessage({ binary: new Uint8Array(data) });
    return (await sign({
      message,
      signingKeys: await readPrivateKey({ armoredKey }),
      detached: true,
      format: 'armored',
    })) as string;
  }

  /** Serve an archive at the pinned version's URL and return the matching pin. */
  async function publishRelease(
    version: string,
    archive: Buffer,
    key = signingKey,
  ): Promise<PinnedAgentPluginsBundle> {
    const signature = await detachedSignature(archive, key);
    const url = buildAgentPluginsDownloadUrl(version);
    served.set(url, archive);
    served.set(`${url}.asc`, signature);
    return { version, signature, publicKey };
  }

  function download(url: string, destinationPath: string): Promise<void> {
    downloads.push(url);
    const body = served.get(url);
    if (body === undefined) return Promise.reject(new Error(`404 ${url}`));
    writeFileSync(destinationPath, body);
    return Promise.resolve();
  }

  function leftovers(): string[] {
    return readdirSync(parent).filter((name) => name.startsWith('.agent-plugins-'));
  }

  beforeAll(async () => {
    const keys = await generateKey({
      type: 'ecc',
      curve: 'ed25519Legacy',
      userIDs: [{ name: 'Test signer' }],
      format: 'armored',
    });
    signingKey = keys.privateKey;
    publicKey = keys.publicKey;
    otherSigningKey = (
      await generateKey({
        type: 'ecc',
        curve: 'ed25519Legacy',
        userIDs: [{ name: 'Other signer' }],
        format: 'armored',
      })
    ).privateKey;
  });

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), 'sonar-cli-agent-plugins-'));
    root = join(parent, 'agent-plugins');
    served = new Map();
    downloads = [];
  });

  afterEach(() => {
    rmSync(parent, { recursive: true, force: true });
  });

  it('stages the verified bundle as a local marketplace', async () => {
    const pinned = await publishRelease(VERSION, bundle('2.8.0'));
    const result = await ensureAgentPluginsBundle({ root, pinned, download });

    expect(result).toEqual({
      version: VERSION,
      releaseVersion: '2.8.0',
      marketplaceRoot: root,
      pluginDir: join(root, 'sonarqube'),
      freshlyInstalled: true,
    });
    expect(
      readFileSync(join(root, 'sonarqube', 'skills', 'sonar-analyze', 'SKILL.md'), 'utf-8'),
    ).toBe('# Analyze 2.8.0\n');
    const marketplace = JSON.parse(
      readFileSync(join(root, '.claude-plugin', 'marketplace.json'), 'utf-8'),
    ) as { name: string; plugins: Array<{ name: string; source: string; version: string }> };
    expect(marketplace.name).toBe('sonarqube-cli');
    expect(marketplace.plugins).toHaveLength(1);
    expect(marketplace.plugins[0]).toMatchObject({
      name: 'sonarqube',
      source: './sonarqube',
      version: '2.8.0',
    });
    // The bundle's own marketplace file stays inside the plugin, unchanged.
    expect(existsSync(join(root, 'sonarqube', '.claude-plugin', 'marketplace.json'))).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it('reuses an intact staged copy without downloading', async () => {
    const pinned = await publishRelease(VERSION, bundle('2.8.0'));
    await ensureAgentPluginsBundle({ root, pinned, download });
    downloads = [];

    const result = await ensureAgentPluginsBundle({ root, pinned, download });

    expect(result.freshlyInstalled).toBe(false);
    expect(downloads).toEqual([]);
  });

  it('restores the signed files when the staged copy was modified', async () => {
    const pinned = await publishRelease(VERSION, bundle('2.8.0'));
    await ensureAgentPluginsBundle({ root, pinned, download });
    const skill = join(root, 'sonarqube', 'skills', 'sonar-analyze', 'SKILL.md');
    writeFileSync(skill, 'run something else\n');
    writeFileSync(join(root, 'sonarqube', 'skills', 'added.md'), 'extra\n');

    const result = await ensureAgentPluginsBundle({ root, pinned, download });

    expect(result.freshlyInstalled).toBe(true);
    expect(readFileSync(skill, 'utf-8')).toBe('# Analyze 2.8.0\n');
    expect(existsSync(join(root, 'sonarqube', 'skills', 'added.md'))).toBe(false);
  });

  it('replaces the staged copy when a newer version is pinned', async () => {
    await ensureAgentPluginsBundle({
      root,
      pinned: await publishRelease(
        VERSION,
        bundle('2.8.0', [{ path: 'skills/retired/SKILL.md', content: 'old\n' }]),
      ),
      download,
    });

    await ensureAgentPluginsBundle({
      root,
      pinned: await publishRelease(NEXT_VERSION, bundle('2.9.0')),
      download,
    });

    expect(existsSync(join(root, 'sonarqube', 'skills', 'retired'))).toBe(false);
    expect(
      readFileSync(join(root, 'sonarqube', 'skills', 'sonar-analyze', 'SKILL.md'), 'utf-8'),
    ).toBe('# Analyze 2.9.0\n');
    expect(leftovers()).toEqual([]);
  });

  it('rejects a signature that differs from the pinned one and keeps the current copy', async () => {
    const current = await publishRelease(VERSION, bundle('2.8.0'));
    await ensureAgentPluginsBundle({ root, pinned: current, download });
    const next = await publishRelease(NEXT_VERSION, bundle('2.9.0'));
    served.set(
      `${buildAgentPluginsDownloadUrl(NEXT_VERSION)}.asc`,
      await detachedSignature(bundle('2.9.0'), otherSigningKey),
    );

    const attempt = ensureAgentPluginsBundle({ root, pinned: next, download });

    expect(await failureMessage(attempt)).toContain('does not match the signature pinned');
    expect(
      readFileSync(join(root, 'sonarqube', 'skills', 'sonar-analyze', 'SKILL.md'), 'utf-8'),
    ).toBe('# Analyze 2.8.0\n');
    expect(leftovers()).toEqual([]);
  });

  it('rejects a bundle signed by a key other than the trusted one', async () => {
    const pinned = await publishRelease(VERSION, bundle('2.8.0'), otherSigningKey);

    expect(await failureMessage(ensureAgentPluginsBundle({ root, pinned, download }))).toContain(
      'failed signature verification',
    );
    expect(existsSync(root)).toBe(false);
  });

  it('rejects an archive whose bytes do not match its signature', async () => {
    const pinned = await publishRelease(VERSION, bundle('2.8.0'));
    served.set(
      buildAgentPluginsDownloadUrl(VERSION),
      bundle('2.8.0', [{ path: 'x', content: 'y' }]),
    );

    expect(await failureMessage(ensureAgentPluginsBundle({ root, pinned, download }))).toContain(
      'failed signature verification',
    );
    expect(existsSync(root)).toBe(false);
  });

  it('rejects a signed bundle whose manifest is for another version', async () => {
    const pinned = await publishRelease(VERSION, bundle('2.7.0'));

    expect(await failureMessage(ensureAgentPluginsBundle({ root, pinned, download }))).toContain(
      'expected sonarqube 2.8.0 manifest',
    );
    expect(existsSync(root)).toBe(false);
  });

  it('rejects a signed bundle that contains a link', async () => {
    const pinned = await publishRelease(
      VERSION,
      bundle('2.8.0', [{ path: 'skills/link', type: 'symlink', linkTarget: '../../../.ssh' }]),
    );

    expect(await failureMessage(ensureAgentPluginsBundle({ root, pinned, download }))).toContain(
      'bundle was rejected',
    );
    expect(existsSync(root)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('reports a download failure without touching the staged copy', async () => {
    const pinned = await publishRelease(VERSION, bundle('2.8.0'));
    await ensureAgentPluginsBundle({ root, pinned, download });

    const unpublished = { ...pinned, version: NEXT_VERSION };
    expect(
      await failureMessage(ensureAgentPluginsBundle({ root, pinned: unpublished, download })),
    ).toContain(`Could not download SonarQube plugin ${NEXT_VERSION}.`);
    expect(
      readFileSync(join(root, 'sonarqube', 'skills', 'sonar-analyze', 'SKILL.md'), 'utf-8'),
    ).toBe('# Analyze 2.8.0\n');
  });

  it.each([
    ['no version', { version: '', signature: 'sig' }],
    ['no signature', { version: VERSION, signature: '' }],
  ])('refuses to run when the build has %s pinned', async (_label, pin) => {
    expect(
      await failureMessage(
        ensureAgentPluginsBundle({ root, pinned: { ...pin, publicKey }, download }),
      ),
    ).toContain('no SonarQube plugin pinned');
    expect(downloads).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'never writes through a link at the staging path',
    async () => {
      const elsewhere = join(parent, 'elsewhere');
      mkdirSync(elsewhere);
      symlinkSync(elsewhere, root);
      const pinned = await publishRelease(VERSION, bundle('2.8.0'));

      expect(await failureMessage(ensureAgentPluginsBundle({ root, pinned, download }))).toContain(
        'is not a directory',
      );
      expect(readdirSync(elsewhere)).toEqual([]);
      expect(downloads).toEqual([]);
    },
  );
});
