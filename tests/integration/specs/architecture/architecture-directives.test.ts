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

// Integration tests for architecture reads on the public architecture API

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type {
  DirectiveInput,
  ProjectDirective,
} from '@/commands/architecture/_common/directives.ts';

import { TestHarness } from '../../harness';
const directive: DirectiveInput = {
  type: 'REMOVE_EDGE',
  ecosystem: 'java',
  graphType: 'namespace_graph',
  fromNodeKey: 'app:a',
  toNodeKey: 'app:b',
};
describe('public project directives', () => {
  let h: TestHarness;
  beforeEach(async () => {
    h = await TestHarness.create();
  });
  afterEach(async () => {
    await h.dispose();
  });
  function deleteCommand(id: string): string {
    h.cwd.writeFile('deletes.json', JSON.stringify({ delete: [{ id }] }));
    return 'arch directives set -p shop --file deletes.json';
  }
  it('treats missing, null and default perspectives as one operation and sends the default on create', async () => {
    const server = await configured((api) =>
      api.withDirectives([
        {
          ...directive,
          graphPerspective: 'default_perspective',
          id: '00000000-0000-4000-8000-000000000001',
          projectId: 'shop-branch-id',
        },
      ]),
    );
    h.cwd.writeFile(
      'changes.json',
      JSON.stringify({
        create: [
          directive,
          { ...directive, graphPerspective: null },
          { ...directive, fromNodeKey: 'app:new' },
          { ...directive, fromNodeKey: 'app:new', graphPerspective: 'default_perspective' },
        ],
      }),
    );
    const result = await h.run('arch directives set -p shop --file changes.json');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Created 1 directives');
    expect(result.stdout).toContain('Skipped 3 existing');
    const posts = server
      .getRecordedRequests()
      .filter((r) => r.method === 'POST' && r.path.includes('project-directives'));
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0].body!).graphPerspective).toBe('default_perspective');
    expect(JSON.parse(posts[0].body!).origin).toBe('sonarqube-cli');
  });

  it.each([
    '',
    ' ',
    ' default_perspective ',
    'transformed_code_perspective',
    'transformed_model_perspective',
  ])(
    'skips equivalent stored and batch identities without rewriting %s',
    async (graphPerspective) => {
      const server = await configured((api) =>
        api.withDirectives([
          {
            ...directive,
            graphPerspective,
            id: '00000000-0000-4000-8000-000000000001',
            projectId: 'shop-branch-id',
          },
        ]),
      );
      h.cwd.writeFile(
        'changes.json',
        JSON.stringify({
          create: [
            directive,
            { ...directive, fromNodeKey: 'app:new' },
            { ...directive, fromNodeKey: 'app:new', graphPerspective },
          ],
        }),
      );
      const result = await h.run('arch directives set -p shop --file changes.json');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Created 1 directives');
      expect(result.stdout).toContain('Skipped 2 existing');
      const posts = server
        .getRecordedRequests()
        .filter((r) => r.method === 'POST' && r.path.includes('project-directives'));
      expect(posts).toHaveLength(1);
      expect(JSON.parse(posts[0].body!).graphPerspective).toBe('default_perspective');
    },
  );

  it.each([
    ['', 'default_perspective'],
    [' ', 'default_perspective'],
    ['transformed_model_perspective', 'default_perspective'],
    ['transformed_code_perspective', 'default_perspective'],
    [' default_perspective ', 'default_perspective'],
    [' custom_view ', 'custom_view'],
    ['default_perspective', 'transformed_model_perspective'],
  ])('preserves an explicit perspective change from %s to %s', async (before, after) => {
    const id = '00000000-0000-4000-8000-000000000001';
    const server = await configured((api) =>
      api.withDirectives([
        {
          ...directive,
          id,
          projectId: 'shop-branch-id',
          graphPerspective: before,
          origin: 'ui',
          description: 'keep description',
        },
      ]),
    );
    h.cwd.writeFile('changes.json', JSON.stringify({ update: [{ id, graphPerspective: after }] }));
    const command = 'arch directives set -p shop --file changes.json';
    const preview = await h.run(command + ' --dry-run');
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toContain(after);
    expect(
      server.getRecordedRequests().filter((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method)),
    ).toHaveLength(0);
    const applied = await h.run(command);
    expect(applied.exitCode).toBe(0);
    const patches = server.getRecordedRequests().filter((r) => r.method === 'PATCH');
    expect(patches).toHaveLength(1);
    const body = JSON.parse(patches[0].body!);
    expect(body.graphPerspective).toBe(after);
    expect(body.origin).toBe('ui');
    expect(body).not.toHaveProperty('description');
    expect((await h.run(command)).exitCode).toBe(0);
    expect(server.getRecordedRequests().filter((r) => r.method === 'PATCH')).toHaveLength(1);
  });

  it.each([
    '',
    ' ',
    ' default_perspective ',
    'transformed_code_perspective',
    'transformed_model_perspective',
  ])('checks node keys for default alias %s without rewriting it', async (graphPerspective) => {
    const server = await configured((api) =>
      api.withStructure('java', [
        { nodeCount: 1, edgeCount: 0, nodes: [{ id: 1, name: 'app', kind: 'module', edges: [] }] },
      ]),
    );
    h.cwd.writeFile(
      'changes.json',
      JSON.stringify({ create: [{ ...directive, graphPerspective }] }),
    );
    const result = await h.run('arch directives set -p shop --file changes.json');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("node 'app:a' was not found");
    expect(result.stderr).toContain("node 'app:b' was not found");
    expect(result.stderr).not.toContain('Node keys were not checked for');
    const posts = server
      .getRecordedRequests()
      .filter((r) => r.method === 'POST' && r.path.includes('project-directives'));
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0].body!).graphPerspective).toBe(graphPerspective);
  });

  it.each([' ', 'transformed_code_perspective', ' default_perspective '])(
    'rejects an update collision with the default alias %s before writing',
    async (graphPerspective) => {
      const id = '00000000-0000-4000-8000-000000000001';
      const server = await configured((api) =>
        api.withDirectives([
          { ...directive, fromNodeKey: 'app:first', id, projectId: 'shop-branch-id' },
          {
            ...directive,
            graphPerspective,
            id: '00000000-0000-4000-8000-000000000002',
            projectId: 'shop-branch-id',
          },
        ]),
      );
      h.cwd.writeFile('changes.json', JSON.stringify({ update: [{ id, fromNodeKey: 'app:a' }] }));
      const result = await h.run('arch directives set -p shop --file changes.json');
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('An update would duplicate another directive');
      expect(
        server.getRecordedRequests().filter((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method)),
      ).toHaveLength(0);
    },
  );

  it.each([false, true])(
    'rejects a full project before writing even with duplicate identities (dryRun=%s)',
    async (dryRun) => {
      const rows = Array.from({ length: 1000 }, (_, i) => ({
        ...directive,
        id: '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
        projectId: 'shop-branch-id',
      }));
      const server = await configured((api) => api.withDirectives(rows));
      h.cwd.writeFile(
        'changes.json',
        JSON.stringify({
          create: [{ ...directive, fromNodeKey: 'app:new' }],
          delete: [{ id: rows[0].id }],
        }),
      );
      const result = await h.run(
        'arch directives set -p shop --file changes.json' + (dryRun ? ' --dry-run' : ''),
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('limit of 1000 directives');
      expect(
        server.getRecordedRequests().filter((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method)),
      ).toHaveLength(0);
      h.cwd.writeFile('changes.json', JSON.stringify({ create: [directive] }));
      expect((await h.run('arch directives set -p shop --file changes.json')).exitCode).toBe(0);
    },
  );

  it('creates up to the project capacity after skipping duplicates', async () => {
    const rows = Array.from({ length: 999 }, (_, i) => ({
      ...directive,
      id: '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
      projectId: 'shop-branch-id',
    }));
    const server = await configured((api) => api.withDirectives(rows));
    h.cwd.writeFile(
      'changes.json',
      JSON.stringify({ create: [directive, { ...directive, fromNodeKey: 'app:new' }] }),
    );
    expect((await h.run('arch directives set -p shop --file changes.json')).exitCode).toBe(0);
    expect(
      server
        .getRecordedRequests()
        .filter((r) => r.method === 'POST' && r.path.includes('project-directives')),
    ).toHaveLength(1);
  });

  it('omits untouched optional PATCH fields and preserves the origin from the fresh guard read', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const original = {
      ...directive,
      id,
      projectId: 'shop-branch-id',
      description: 'old',
      graphPerspective: 'old',
      origin: 'old-origin',
    };
    const server = await configured((api) => {
      api.withDirectives([original]);
      const handle = api.handle.bind(api);
      let reads = 0;
      api.handle = (resource, request) => {
        if (
          resource === 'project-directives' &&
          request.method === 'GET' &&
          request.modelId &&
          ++reads === 2
        )
          api.withDirectives([
            {
              ...original,
              description: 'concurrent',
              graphPerspective: 'concurrent',
              origin: 'fresh-origin',
            },
          ]);
        return handle(resource, request);
      };
    });
    h.cwd.writeFile('changes.json', JSON.stringify({ update: [{ id, fromNodeKey: 'app:new' }] }));
    const result = await h.run('arch directives set -p shop --file changes.json');
    expect(result.exitCode).toBe(0);
    const patch = JSON.parse(server.getRecordedRequests().find((r) => r.method === 'PATCH')!.body!);
    expect(patch).toEqual({ ...directive, fromNodeKey: 'app:new', origin: 'fresh-origin' });
    const read = await h.run(`arch directives get -p shop --id ${id} --format json`);
    expect(JSON.parse(read.stdout).directive).toMatchObject({
      description: 'concurrent',
      graphPerspective: 'concurrent',
      origin: 'fresh-origin',
    });
  });

  it('reads persisted long optional fields and leaves them omitted from an unrelated update', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const server = await configured((api) =>
      api.withDirectives([
        {
          ...directive,
          id,
          projectId: 'shop-branch-id',
          graphPerspective: 'p'.repeat(256),
          description: 'd'.repeat(10001),
        },
      ]),
    );
    h.cwd.writeFile('changes.json', JSON.stringify({ update: [{ id, toNodeKey: 'app:next' }] }));
    expect((await h.run('arch directives set -p shop --file changes.json')).exitCode).toBe(0);
    const patch = JSON.parse(server.getRecordedRequests().find((r) => r.method === 'PATCH')!.body!);
    expect(patch).not.toHaveProperty('description');
    expect(patch).not.toHaveProperty('graphPerspective');
  });

  it('warns on exact missing node keys using the complete current graph without rejecting writes', async () => {
    const server = await configured((api) =>
      api.withStructure('java', [
        {
          nodeCount: 3,
          edgeCount: 0,
          nodes: [
            {
              id: 1,
              name: 'app',
              kind: 'module',
              separator: ':',
              edges: [],
              nodes: [
                {
                  id: 2,
                  name: 'valid',
                  kind: 'package',
                  edges: [],
                  nodes: [{ id: 3, name: 'deep', kind: 'class', edges: [] }],
                },
              ],
            },
          ],
        },
      ]),
    );
    h.cwd.writeFile(
      'changes.json',
      JSON.stringify({
        create: [
          { ...directive, fromNodeKey: 'app:valid.deep', toNodeKey: 'missing-edge' },
          { ...directive, type: 'RENAME_NODE', fromNodeKey: 'app:valid', toNodeKey: 'new-label' },
          {
            ...directive,
            type: 'MOVE_NODE',
            fromNodeKey: 'missing-source',
            toNodeKey: 'missing-target',
          },
        ],
      }),
    );
    const result = await h.run('arch directives set -p shop --file changes.json --dry-run');
    expect(result.exitCode).toBe(0);
    for (const key of ['missing-edge', 'missing-source', 'missing-target'])
      expect(result.stderr).toContain(`node '${key}' was not found`);
    expect(result.stderr).not.toContain("node 'app:valid.deep' was not found");
    expect(result.stderr).not.toContain("node 'new-label' was not found");
    expect(result.stderr).toContain('The MOVE_NODE destination must be an existing container');
    expect(
      server.getRecordedRequests().filter((r) => r.path.includes('current-architectures')),
    ).toHaveLength(1);
    const written = await h.run('arch directives set -p shop --file changes.json');
    expect(written.exitCode).toBe(0);
    expect(written.stdout).toContain('Created 3 directives');
  });

  it('warns when the current graph cannot be read without blocking directive creation', async () => {
    await configured((api) =>
      api.withStatus('current-architectures', 403, '{"message":"not available"}'),
    );
    const result = await h.run('arch directives set -p shop --file directives.json');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Could not check directive node keys');
  });

  it('reports unavailable graph views without presenting their keys as missing', async () => {
    await configured((api) =>
      api.withStructure('java', [
        { nodeCount: 1, edgeCount: 0, nodes: [{ id: 1, name: 'app', kind: 'module', edges: [] }] },
      ]),
    );
    h.cwd.writeFile(
      'changes.json',
      JSON.stringify({
        create: [
          { ...directive, graphType: 'file_graph' },
          { ...directive, graphPerspective: 'Custom' },
          { ...directive, ecosystem: 'ts', graphType: 'file_graph' },
          { ...directive, type: 'MOVE_NODE', ecosystem: 'ts', graphType: 'file_graph' },
        ],
      }),
    );
    const result = await h.run('arch directives set -p shop --file changes.json --dry-run');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      'Node keys were not checked for file_graph perspective default_perspective',
    );
    expect(result.stderr).toContain(
      'Node keys were not checked for namespace_graph perspective Custom',
    );
    expect(
      result.stderr.match(
        /No current ts graph is available; directive node keys were not checked\./g,
      ),
    ).toHaveLength(1);
    expect(result.stderr).not.toContain('was not found in the current ts graph');
    expect(result.stderr).not.toContain('was not found in the current java graph');
  });

  it.each(['existing', 'batch', 'pending-delete', 'later-page'])(
    'refuses identity collisions before any write: %s',
    async (kind) => {
      const first = '00000000-0000-4000-8000-000000000001';
      const second = '00000000-0000-4000-8000-000000000002';
      const rows: ProjectDirective[] = [
        { ...directive, id: first, projectId: 'shop-branch-id' },
        { ...directive, id: second, projectId: 'shop-branch-id', fromNodeKey: 'app:other' },
      ];
      if (kind === 'later-page')
        rows.splice(
          1,
          0,
          ...Array.from({ length: 99 }, (_, i) => ({
            ...directive,
            id: `00000000-0000-4000-8000-${String(i + 3).padStart(12, '0')}`,
            projectId: 'shop-branch-id',
            fromNodeKey: `filler:${i}`,
          })),
        );
      const server = await h
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('token')
        .withProject('shop', (p) => p.withArchitecture((a) => a.withDirectives(rows)))
        .start();
      h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
      const update =
        kind === 'batch'
          ? [
              { id: first, fromNodeKey: 'app:new' },
              { id: second, fromNodeKey: 'app:new' },
            ]
          : [{ id: first, fromNodeKey: 'app:other' }];
      for (const create of [[], [{ ...directive, fromNodeKey: 'new:source' }]]) {
        h.cwd.writeFile(
          'changes.json',
          JSON.stringify({
            create,
            update,
            ...(kind === 'pending-delete' ? { delete: [{ id: second }] } : {}),
          }),
        );
        for (const flag of ['', ' --dry-run']) {
          const result = await h.run(`arch directives set -p shop --file changes.json${flag}`);
          expect(result.exitCode).not.toBe(0);
          expect(result.stderr).toContain('An update would duplicate another directive');
        }
      }
      expect(
        server
          .getRecordedRequests()
          .filter(
            (r) =>
              ['POST', 'PATCH', 'DELETE'].includes(r.method) &&
              r.path.includes('project-directives'),
          ),
      ).toHaveLength(0);
    },
  );

  it('allows an update to a new directive identity after checking all existing identities', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const server = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('token')
      .withProject('shop', (p) =>
        p.withArchitecture((a) =>
          a.withDirectives([{ ...directive, id, projectId: 'shop-branch-id' }]),
        ),
      )
      .start();
    h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
    h.cwd.writeFile('changes.json', JSON.stringify({ update: [{ id, fromNodeKey: 'app:new' }] }));
    expect((await h.run('arch directives set -p shop --file changes.json')).exitCode).toBe(0);
    const read = await h.run(`arch directives get -p shop --id ${id} --format json`);
    expect(JSON.parse(read.stdout).directive.fromNodeKey).toBe('app:new');
  });

  it.each(['get', 'update', 'delete'])(
    'identifies an unknown directive without blaming the project: %s',
    async (operation) => {
      const server = await configured();
      const id = '00000000-0000-4000-8000-000000000999';
      h.cwd.writeFile(
        'changes.json',
        JSON.stringify({
          create: [directive],
          [operation]: [{ id, ...(operation === 'update' ? { description: 'updated' } : {}) }],
        }),
      );
      const result = await h.run(
        operation === 'get'
          ? `arch directives get -p shop --id ${id}`
          : 'arch directives set -p shop --file changes.json',
      );
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(`Directive ${id} was not found`);
      expect(result.stderr).not.toContain('sonar list projects');
      expect(
        server
          .getRecordedRequests()
          .filter(
            (r) =>
              ['POST', 'PATCH', 'DELETE'].includes(r.method) &&
              r.path.includes('project-directives'),
          ),
      ).toHaveLength(0);
    },
  );

  it.each([
    { operation: 'update', create: false },
    { operation: 'delete', create: false },
    { operation: 'update', create: true },
    { operation: 'delete', create: true },
  ])(
    'keeps a missing guard read diagnostic without claiming a write: %j',
    async ({ operation, create }) => {
      const id = '00000000-0000-4000-8000-000000000001';
      const server = await h
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('token')
        .withProject('shop', (p) =>
          p.withArchitecture((a) =>
            a
              .withDirectives([{ ...directive, id, projectId: 'shop-branch-id' }])
              .withDirectiveReadFailure(2, 404),
          ),
        )
        .start();
      h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
      h.cwd.writeFile(
        'changes.json',
        JSON.stringify({
          create: create ? [{ ...directive, fromNodeKey: 'app:new' }] : [],
          [operation]: [{ id, ...(operation === 'update' ? { description: 'updated' } : {}) }],
        }),
      );
      const result = await h.run('arch directives set -p shop --file changes.json');
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(`Directive ${id} was not found`);
      expect(result.stderr).not.toContain('may already have been applied');
      expect(result.stderr).not.toContain('sonar list projects');
      if (create) {
        expect(result.stderr).toContain('stopped after 1 confirmed writes');
        expect(result.stderr).toContain('The next change was not sent');
      }
      expect(
        server.getRecordedRequests().filter((r) => ['PATCH', 'DELETE'].includes(r.method)),
      ).toHaveLength(0);
      expect(
        server
          .getRecordedRequests()
          .filter((r) => r.method === 'POST' && r.path.includes('project-directives')),
      ).toHaveLength(create ? 1 : 0);
    },
  );

  it.each([false, true])(
    'identifies a DELETE request 404 after successful guard reads, with prior creation: %s',
    async (create) => {
      const id = '00000000-0000-4000-8000-000000000001';
      const server = await h
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('token')
        .withProject('shop', (p) =>
          p.withArchitecture((a) =>
            a
              .withDirectives([{ ...directive, id, projectId: 'shop-branch-id' }])
              .withStatus(
                'project-directives',
                404,
                '{"message":"directive disappeared"}',
                'DELETE',
              ),
          ),
        )
        .start();
      h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
      h.cwd.writeFile(
        'changes.json',
        JSON.stringify({
          create: create ? [{ ...directive, fromNodeKey: 'app:new' }] : [],
          delete: [{ id }],
        }),
      );
      const result = await h.run('arch directives set -p shop --file changes.json');
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(`Directive ${id} was not found`);
      expect(result.stderr).not.toContain('sonar list projects');
      expect(result.stderr).not.toContain('may already have been applied');
      expect(server.getRecordedRequests().filter((r) => r.method === 'DELETE')).toHaveLength(1);
      expect(
        server.getRecordedRequests().filter((r) => r.method === 'GET' && r.path.endsWith('/' + id)),
      ).toHaveLength(2);
      expect(
        server
          .getRecordedRequests()
          .filter((r) => r.method === 'POST' && r.path.includes('project-directives')),
      ).toHaveLength(create ? 1 : 0);
      if (create) {
        expect(result.stderr).toContain('stopped after 1 confirmed writes');
        expect(result.stderr).toContain('The server rejected the next directive');
        expect(result.stderr).toMatch(/Created ids: [0-9a-f-]{36}/);
      }
    },
  );
  for (const operation of ['update', 'delete']) {
    for (const create of [false, true]) {
      for (const { failure, status } of [
        { failure: 'server', status: 500 },
        { failure: 'timeout', status: 408 },
        { failure: 'malformed', status: 200 },
        { failure: 'wrong-project', status: 200 },
        { failure: 'forbidden', status: 403 },
        { failure: 'missing', status: 404 },
        { failure: 'limited', status: 429 },
      ]) {
        it(`does not claim an attempted ${operation} when its guard read fails (${failure}, create=${create})`, async () => {
          const id = '00000000-0000-4000-8000-000000000001';
          const body =
            failure === 'wrong-project'
              ? JSON.stringify({ ...directive, id, projectId: 'different-project' })
              : '{}';
          const isRetried = [408, 429, 500].includes(status);
          const server = await configured((api) => {
            api
              .withDirectives([{ ...directive, id, projectId: 'shop-branch-id' }])
              .withDirectiveReadResponse(2, status, body);
            if (isRetried) {
              api
                .withDirectiveReadResponse(3, status, body)
                .withDirectiveReadResponse(4, status, body);
            }
          });
          h.cwd.writeFile(
            'changes.json',
            JSON.stringify({
              create: create ? [{ ...directive, fromNodeKey: 'app:new' }] : [],
              [operation]: [{ id, ...(operation === 'update' ? { description: 'Changed' } : {}) }],
            }),
          );
          const result = await h.run('arch directives set -p shop --file changes.json');
          expect(result.exitCode).toBe(1);
          expect(result.stderr).not.toContain('may already have been applied');
          expect(result.stderr).not.toContain(`Attempted ${operation}`);
          expect(
            server.getRecordedRequests().filter((r) => ['PATCH', 'DELETE'].includes(r.method)),
          ).toHaveLength(0);
          const posts = server
            .getRecordedRequests()
            .filter((r) => r.method === 'POST' && r.path.includes('project-directives'));
          expect(posts).toHaveLength(create ? 1 : 0);
          if (create) {
            expect(result.stderr).toContain('stopped after 1 confirmed writes');
            expect(result.stderr).toContain('The next change was not sent');
            const saved = await h.run('arch directives get -p shop --format json');
            expect(saved.exitCode).toBe(0);
            const created = (
              JSON.parse(saved.stdout) as { directives: ProjectDirective[] }
            ).directives.find((row: ProjectDirective) => row.fromNodeKey === 'app:new');
            expect(created).toBeDefined();
            expect(result.stderr).toContain(created!.id);
          } else if (status === 403 || status === 404 || status === 429) {
            expect(result.stderr).not.toContain('The current state of directive');
            if (status === 404) expect(result.stderr).toContain(`Directive ${id} was not found`);
            else expect(result.stderr).toContain(String(status));
          } else {
            expect(result.stderr).toContain('No write request was sent');
            expect(result.stderr).toContain('nothing was changed');
          }
        });
      }
    }
  }

  it('does not suggest another page for an empty project', async () => {
    await configured();
    const read = await h.run('arch directives get -p shop --format text');
    expect(read.exitCode).toBe(0);
    expect(read.stdout).toContain('No directives are visible');
    expect(read.stdout).not.toContain('Use --page to continue');
  });

  it('previews and applies a mixed change file, preserving unmentioned directives and unchanged fields', async () => {
    const first = '00000000-0000-4000-8000-000000000001';
    const second = '00000000-0000-4000-8000-000000000002';
    const retained = '00000000-0000-4000-8000-000000000003';
    const original = {
      ...directive,
      id: first,
      projectId: 'shop-branch-id',
      description: 'before',
      origin: 'SONAR_CLI',
    };
    const server = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('token')
      .withProject('shop', (p) =>
        p.withArchitecture((a) =>
          a.withDirectives([
            original,
            { ...original, id: second, fromNodeKey: 'delete:me' },
            { ...original, id: retained, fromNodeKey: 'retain:me' },
          ]),
        ),
      )
      .start();
    h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
    const added = { ...directive, fromNodeKey: 'new:source' };
    h.cwd.writeFile(
      'changes.json',
      JSON.stringify({
        create: [added, added],
        update: [{ id: first, description: 'after' }],
        delete: [{ id: second }],
      }),
    );
    const preview = await h.run('arch directives set -p shop --file changes.json --dry-run');
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toContain('Would create');
    expect(preview.stdout).toContain('Would update');
    expect(preview.stdout).toContain('Would delete');
    expect(preview.stdout).toContain('before');
    expect(preview.stdout).toContain('after');
    expect(
      server
        .getRecordedRequests()
        .filter(
          (r) =>
            ['POST', 'PATCH', 'DELETE'].includes(r.method) && r.path.includes('project-directives'),
        ),
    ).toHaveLength(0);
    const apply = await h.run('arch directives set -p shop --file changes.json');
    expect(apply.exitCode).toBe(0);
    const mutations = server
      .getRecordedRequests()
      .filter(
        (r) =>
          ['POST', 'PATCH', 'DELETE'].includes(r.method) && r.path.includes('project-directives'),
      );
    expect(mutations.map((r) => r.method)).toEqual(['POST', 'PATCH', 'DELETE']);
    const read = await h.run('arch directives get -p shop --format json');
    const rows = JSON.parse(read.stdout).directives as ProjectDirective[];
    expect(rows).toHaveLength(3);
    expect(rows.find((d) => d.id === first)).toEqual({ ...original, description: 'after' });
    expect(rows.some((d) => d.id === second)).toBe(false);
    expect(rows.find((d) => d.id === retained)?.fromNodeKey).toBe('retain:me');
    h.cwd.writeFile(
      'changes.json',
      JSON.stringify({ create: [added], update: [{ id: first, description: 'after' }] }),
    );
    expect((await h.run('arch directives set -p shop --file changes.json')).exitCode).toBe(0);
    expect(
      server
        .getRecordedRequests()
        .filter(
          (r) =>
            ['POST', 'PATCH', 'DELETE'].includes(r.method) && r.path.includes('project-directives'),
        ),
    ).toHaveLength(3);
  });

  it.each([
    { value: [] },
    { directives: [directive] },
    { create: null },
    { update: null },
    { delete: null },
    { unknown: [] },
    { create: [directive], update: [{ id: 'invalid' }] },
    {
      create: [directive],
      update: [{ id: '00000000-0000-4000-8000-000000000001', description: null }],
    },
    {
      update: [{ id: '00000000-0000-4000-8000-000000000001' }],
      delete: [{ id: '00000000-0000-4000-8000-000000000001' }],
    },
    { delete: [{ id: '00000000-0000-4000-8000-000000000001', description: 'wrong' }] },
  ])('refuses invalid or conflicting change files before any write: %j', async (input) => {
    const value = 'value' in input ? input.value : input;
    const server = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('token')
      .withProject('shop', (p) =>
        p.withArchitecture((a) =>
          a.withDirectives([
            {
              ...directive,
              id: '00000000-0000-4000-8000-000000000001',
              projectId: 'shop-branch-id',
            },
          ]),
        ),
      )
      .start();
    h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
    h.cwd.writeFile('changes.json', JSON.stringify(value));
    expect((await h.run('arch directives set -p shop --file changes.json')).exitCode).not.toBe(0);
    expect(
      server
        .getRecordedRequests()
        .filter(
          (r) =>
            ['POST', 'PATCH', 'DELETE'].includes(r.method) && r.path.includes('project-directives'),
        ),
    ).toHaveLength(0);
  });

  it('stops a mixed batch after a rejected update and reports the confirmed creation without deleting', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const removed = '00000000-0000-4000-8000-000000000002';
    const server = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('token')
      .withProject('shop', (p) =>
        p.withArchitecture((a) =>
          a
            .withDirectives([
              { ...directive, id, projectId: 'shop-branch-id' },
              { ...directive, id: removed, projectId: 'shop-branch-id', fromNodeKey: 'delete:me' },
            ])
            .withStatus('project-directives', 403, '{"message":"update rejected"}', 'PATCH'),
        ),
      )
      .start();
    h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
    h.cwd.writeFile(
      'changes.json',
      JSON.stringify({
        create: [{ ...directive, fromNodeKey: 'new:source' }],
        update: [{ id, description: 'changed' }],
        delete: [{ id: removed }],
      }),
    );
    const result = await h.run('arch directives set -p shop --file changes.json');
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('stopped after 1 confirmed writes');
    expect(result.stderr).toMatch(/Created ids: [0-9a-f-]{36}/);
    expect(
      server
        .getRecordedRequests()
        .filter(
          (r) =>
            ['POST', 'PATCH', 'DELETE'].includes(r.method) && r.path.includes('project-directives'),
        )
        .map((r) => r.method),
    ).toEqual(['POST', 'PATCH']);
  });

  it('accepts an empty change file as a no-op and rejects create/delete of the same operation', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const server = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('token')
      .withProject('shop', (p) =>
        p.withArchitecture((a) =>
          a.withDirectives([{ ...directive, id, projectId: 'shop-branch-id' }]),
        ),
      )
      .start();
    h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
    h.cwd.writeFile('changes.json', '{}');
    expect((await h.run('arch directives set -p shop --file changes.json')).exitCode).toBe(0);
    h.cwd.writeFile('changes.json', JSON.stringify({ create: [directive], delete: [{ id }] }));
    const conflict = await h.run('arch directives set -p shop --file changes.json');
    expect(conflict.exitCode).not.toBe(0);
    expect(conflict.stderr).toContain('conflicts');
    expect(
      server
        .getRecordedRequests()
        .filter(
          (r) =>
            ['POST', 'PATCH', 'DELETE'].includes(r.method) && r.path.includes('project-directives'),
        ),
    ).toHaveLength(0);
  });

  it('shows perspectives and descriptions in create previews', async () => {
    const server = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('token')
      .withProject('shop', (p) => p.withArchitecture((a) => a.withDirectives([])))
      .start();
    h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
    h.cwd.writeFile(
      'changes.json',
      JSON.stringify({
        create: [
          { ...directive, graphPerspective: 'First', description: 'Explain first' },
          { ...directive, graphPerspective: 'Second', description: 'Explain second' },
        ],
      }),
    );
    const preview = await h.run('arch directives set -p shop --file changes.json --dry-run');
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toContain('[First]');
    expect(preview.stdout).toContain('[Second]');
    expect(preview.stdout).toContain('Explain first');
    expect(preview.stdout).toContain('Explain second');
    expect(
      server
        .getRecordedRequests()
        .filter((r) => r.method === 'POST' && r.path.includes('project-directives')),
    ).toHaveLength(0);
  });

  it('exposes only get and set, with explicit mutation operations', async () => {
    const help = await h.run('arch directives --help');
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('get');
    expect(help.stdout).toContain('set');
    const setHelp = await h.run('arch directives set --help');
    expect(setHelp.stdout).toContain('--file');
    expect(setHelp.stdout).not.toContain('--operation');
    for (const verb of ['add', 'update', 'delete']) {
      const legacy = await h.run(`arch directives ${verb}`);
      expect(legacy.exitCode).not.toBe(0);
      expect(legacy.stderr).toMatch(/unknown command/i);
    }
  });

  it.each([
    '--operation delete --file directives.json',
    '--operation create --id 00000000-0000-4000-8000-000000000001',
    '--operation update',
    '--operation replace --file directives.json',
  ])('rejects invalid set options without mutation: %s', async (flags) => {
    const server = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('token')
      .withProject('shop', (p) => p.withArchitecture((a) => a.withDirectives([])))
      .start();
    h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
    h.cwd.writeFile('directives.json', JSON.stringify({ create: [directive] }));
    expect((await h.run(`arch directives set -p shop ${flags}`)).exitCode).not.toBe(0);
    expect(
      server
        .getRecordedRequests()
        .filter(
          (r) =>
            ['POST', 'PATCH', 'DELETE'].includes(r.method) && r.path.includes('project-directives'),
        ),
    ).toHaveLength(0);
  });

  it('reads, previews and updates explicit ids without changing other directives', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const other = '00000000-0000-4000-8000-000000000002';
    const existing = [
      {
        ...directive,
        id,
        projectId: 'shop-branch-id',
        description: 'original',
        origin: 'SONAR_CLI',
      },
      { ...directive, id: other, projectId: 'shop-branch-id', fromNodeKey: 'other' },
    ];
    const server = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('token')
      .withProject('shop', (p) => p.withArchitecture((a) => a.withDirectives(existing)))
      .start();
    h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
    const read = await h.run(`arch directives get -p shop --id ${id} --format json`);
    expect(read.exitCode).toBe(0);
    expect(JSON.parse(read.stdout).directive.description).toBe('original');
    h.cwd.writeFile('updates.json', JSON.stringify({ update: [{ id, description: 'updated' }] }));
    const preview = await h.run('arch directives set -p shop --file updates.json --dry-run');
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toContain('Would update');
    expect(preview.stdout).toContain('original');
    expect(preview.stdout).toContain('updated');
    expect(server.getRecordedRequests().filter((r) => r.method === 'PATCH')).toHaveLength(0);
    const apply = await h.run('arch directives set -p shop --file updates.json');
    expect(apply.exitCode).toBe(0);
    const updated = await h.run('arch directives get -p shop --format json');
    const records: ProjectDirective[] = JSON.parse(updated.stdout).directives;
    expect(records.find((record) => record.id === id)).toMatchObject({
      ...existing[0],
      description: 'updated',
    });
    expect(records.find((record) => record.id === other)).toMatchObject(existing[1]);
    const noop = await h.run('arch directives set -p shop --file updates.json');
    expect(noop.stdout).toMatch(/Skipped 1.*unchanged/);
    expect(server.getRecordedRequests().filter((r) => r.method === 'PATCH')).toHaveLength(1);
    expect(
      server.getRecordedRequests().filter((r) => r.path.includes('current-architectures')),
    ).toHaveLength(0);
    const patch = server.getRecordedRequests().find((r) => r.method === 'PATCH')!;
    expect(JSON.parse(patch.body!)).toEqual({
      ...directive,
      description: 'updated',
      origin: 'SONAR_CLI',
    });
  });

  it('previews and deletes an explicit id without changing other directives', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const other = '00000000-0000-4000-8000-000000000002';
    const server = await configured((api) =>
      api.withDirectives([
        { ...directive, id, projectId: 'shop-branch-id' },
        { ...directive, id: other, projectId: 'shop-branch-id', fromNodeKey: 'other' },
      ]),
    );
    const deletion = await h.run(deleteCommand(id) + ' --dry-run');
    expect(deletion.exitCode).toBe(0);
    expect(server.getRecordedRequests().filter((r) => r.method === 'DELETE')).toHaveLength(0);
    const removed = await h.run(deleteCommand(id));
    expect(removed.exitCode).toBe(0);
    expect((await h.run(`arch directives get -p shop --id ${id}`)).exitCode).not.toBe(0);
    const list = await h.run('arch directives get -p shop --format json');
    expect(JSON.parse(list.stdout).directives.map((d: ProjectDirective) => d.id)).toEqual([other]);
    expect(
      server.getRecordedRequests().filter((r) => r.path.includes('current-architectures')),
    ).toHaveLength(0);
  });

  it.each([
    [{ id: 'not-an-id', description: 'changed' }],
    [{ id: '00000000-0000-4000-8000-000000000001', description: null }],
    [{ id: '00000000-0000-4000-8000-000000000001', surprise: true }],
    [
      { id: '00000000-0000-4000-8000-000000000001' },
      { id: '00000000-0000-4000-8000-000000000001' },
    ],
  ])('rejects invalid updates before writing: %j', async (...items) => {
    const server = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('token')
      .withProject('shop', (p) =>
        p.withArchitecture((a) =>
          a.withDirectives([
            {
              ...directive,
              id: '00000000-0000-4000-8000-000000000001',
              projectId: 'shop-branch-id',
            },
          ]),
        ),
      )
      .start();
    h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
    h.cwd.writeFile('updates.json', JSON.stringify({ update: items }));
    const result = await h.run('arch directives set -p shop --file updates.json');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain('was not found');
    expect(
      server.getRecordedRequests().filter((r) => r.path.includes('project-directives/')),
    ).toHaveLength(0);
    expect(
      server.getRecordedRequests().filter((r) => ['PATCH', 'DELETE'].includes(r.method)),
    ).toHaveLength(0);
  });

  it.each([400, 403, 429, 500])(
    'does not retry rejected or uncertain updates/deletes (%d)',
    async (status) => {
      const id = '00000000-0000-4000-8000-000000000001';
      const server = await h
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('token')
        .withProject('shop', (p) =>
          p.withArchitecture((a) =>
            a
              .withDirectives([{ ...directive, id, projectId: 'shop-branch-id' }])
              .withStatus('project-directives', status, '{"message":"rejected"}', 'PATCH')
              .withStatus('project-directives', status, '{"message":"rejected"}', 'DELETE'),
          ),
        )
        .start();
      h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
      h.cwd.writeFile('updates.json', JSON.stringify({ update: [{ id, description: 'changed' }] }));
      const update = await h.run('arch directives set -p shop --file updates.json');
      const deletion = await h.run(deleteCommand(id));
      expect(update.exitCode).not.toBe(0);
      expect(deletion.exitCode).not.toBe(0);
      expect(server.getRecordedRequests().filter((r) => r.method === 'PATCH')).toHaveLength(1);
      expect(server.getRecordedRequests().filter((r) => r.method === 'DELETE')).toHaveLength(1);
      if (status === 500) {
        expect(update.stderr).toContain(`Inspect directive ${id}`);
        expect(deletion.stderr).toContain(`Inspect directive ${id}`);
      }
    },
  );

  it('rejects a targeted directive from another project before mutation', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const wrong = { ...directive, id, projectId: 'other-branch-id' };
    const server = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('token')
      .withProject('shop', (p) =>
        p.withArchitecture((a) =>
          a
            .withDirectives([{ ...wrong, projectId: 'shop-branch-id' }])
            .withStatus('project-directives', 200, JSON.stringify(wrong), 'GET'),
        ),
      )
      .start();
    h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
    h.cwd.writeFile('updates.json', JSON.stringify({ update: [{ id, description: 'changed' }] }));
    expect((await h.run('arch directives set -p shop --file updates.json')).exitCode).not.toBe(0);
    expect((await h.run(deleteCommand(id))).exitCode).not.toBe(0);
    expect(
      server.getRecordedRequests().filter((r) => ['PATCH', 'DELETE'].includes(r.method)),
    ).toHaveLength(0);
  });

  it.each([200, 403, 429])(
    'does not claim confirmed deletion from a readback with HTTP %d',
    async (status) => {
      const id = '00000000-0000-4000-8000-000000000001';
      const server = await h
        .newFakeServer()
        .asSonarCloud()
        .withAuthToken('token')
        .withProject('shop', (p) =>
          p.withArchitecture((a) =>
            a
              .withDirectives([{ ...directive, id, projectId: 'shop-branch-id' }])
              .withDirectiveDeleteReadResponse(
                status,
                status === 200 ? 'null' : '{"message":"read denied"}',
              ),
          ),
        )
        .start();
      h.withAuth(server.recordedAuthServerUrl(), 'token', 'my-org');
      const deletion = await h.run(deleteCommand(id));
      expect(deletion.exitCode).not.toBe(0);
      expect(deletion.stderr).toContain('deletion could not be confirmed');
      expect(deletion.stderr).toContain(`Inspect directive ${id}`);
      expect(server.getRecordedRequests().filter((r) => r.method === 'DELETE')).toHaveLength(1);
    },
  );

  it('lists every page for duplicate checks, previews and creates additively', async () => {
    const existing: ProjectDirective[] = Array.from({ length: 101 }, (_, i) => ({
      ...directive,
      type: 'REMOVE_EDGE',
      ecosystem: 'java',
      graphType: 'namespace_graph',
      fromNodeKey: 'app:' + i,
      id: '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
      projectId: 'shop-branch-id',
    }));
    const s = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('directive-token')
      .withProject('shop', (p) => p.withArchitecture((a) => a.withDirectives(existing)))
      .start();
    h.withAuth(s.recordedAuthServerUrl(), 'directive-token', 'my-org');
    const read = await h.run('arch directives get -p shop --format json');
    expect(read.exitCode).toBe(0);
    expect(JSON.parse(read.stdout).directives).toHaveLength(50);
    expect(JSON.parse(read.stdout).page.total).toBe(101);
    const secondPage = await h.run(
      'arch directives get -p shop --format json --page 2 --page-size 100',
    );
    expect(secondPage.exitCode).toBe(0);
    expect(JSON.parse(secondPage.stdout).directives).toHaveLength(1);
    const firstText = await h.run('arch directives get -p shop --format text --page-size 100');
    expect(firstText.stdout).toContain('Use --page to continue');
    const lastText = await h.run(
      'arch directives get -p shop --format text --page 2 --page-size 100',
    );
    expect(lastText.stdout).not.toContain('Use --page to continue');
    h.cwd.writeFile(
      'directives.json',
      JSON.stringify({ create: [existing[100], directive, directive] }),
    );
    const preview = await h.run('arch directives set -p shop --file directives.json --dry-run');
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toContain('Skipped 2');
    expect(preview.stderr).not.toContain('No existing directives are visible');
    expect(
      s
        .getRecordedRequests()
        .filter((r) => r.method === 'POST' && r.path.includes('project-directives')),
    ).toHaveLength(0);
    const apply = await h.run('arch directives set -p shop --file directives.json');
    expect(apply.exitCode).toBe(0);
    expect(apply.stdout).toContain('Created 1 directives');
    const noop = await h.run('arch directives set -p shop --file directives.json');
    expect(noop.exitCode).toBe(0);
    expect(noop.stdout).toContain('Created 0 directives');
    const posts = s
      .getRecordedRequests()
      .filter((r) => r.method === 'POST' && r.path.includes('project-directives'));
    expect(posts).toHaveLength(1);
    expect(
      s
        .getRecordedRequests()
        .filter(
          (r) => ['PATCH', 'DELETE'].includes(r.method) && r.path.includes('project-directives'),
        ),
    ).toHaveLength(0);
  });
  it('warns that hidden directives can be duplicated when none are visible on Server', async () => {
    const s = await h
      .newFakeServer()
      .withVersion('2026.6')
      .withAuthToken('directive-token')
      .withProject('shop', (p) => p.withArchitecture((a) => a.withDirectives([])))
      .start();
    h.withAuth(s.baseUrl(), 'directive-token');
    h.cwd.writeFile('directives.json', JSON.stringify({ create: [directive] }));
    const preview = await h.run('arch directives set -p shop --file directives.json --dry-run');
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toContain('Would create: REMOVE_EDGE');
    expect(preview.stderr).toContain(
      'No existing directives are visible. If project permissions hide them, creation can duplicate them.',
    );
    expect(
      s
        .getRecordedRequests()
        .filter((r) => r.method === 'POST' && r.path === '/api/v2/architecture/project-directives'),
    ).toHaveLength(0);
  });
  it('warns about hidden directives before the first create is sent', async () => {
    const s = await h
      .newFakeServer()
      .withVersion('2026.6')
      .withAuthToken('directive-token')
      .withProject('shop', (p) =>
        p.withArchitecture((a) =>
          a
            .withDirectives([])
            .withStatus('project-directives', 403, '{"message":"create rejected"}', 'POST'),
        ),
      )
      .start();
    h.withAuth(s.baseUrl(), 'directive-token');
    h.cwd.writeFile('directives.json', JSON.stringify({ create: [directive] }));
    const result = await h.run('arch directives set -p shop --file directives.json');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('create rejected');
    const warning = result.stderr.indexOf('No existing directives are visible.');
    expect(warning).toBeGreaterThanOrEqual(0);
    expect(warning).toBeLessThan(result.stderr.indexOf('create rejected'));
    expect(
      s
        .getRecordedRequests()
        .filter((r) => r.method === 'POST' && r.path === '/api/v2/architecture/project-directives'),
    ).toHaveLength(1);
  });

  it('relays a backend permission refusal without creating or replacing directives', async () => {
    const s = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('directive-token')
      .withProject('shop', (p) =>
        p.withArchitecture((a) =>
          a.withStatus(
            'project-directives',
            403,
            '{"message":"Missing architecture permission"}',
            'POST',
          ),
        ),
      )
      .start();
    h.withAuth(s.recordedAuthServerUrl(), 'directive-token', 'my-org');
    h.cwd.writeFile('directives.json', JSON.stringify({ create: [directive] }));
    const result = await h.run('arch directives set -p shop --file directives.json');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('permission');
    expect(
      s
        .getRecordedRequests()
        .filter((r) => r.method === 'POST' && r.path.includes('project-directives')),
    ).toHaveLength(1);
  });
  async function configured(
    configure: (api: import('../../harness/fake-architecture').FakeArchitecture) => void = () => {},
  ) {
    const server = await h
      .newFakeServer()
      .asSonarCloud()
      .withAuthToken('directive-token')
      .withProject('shop', (project) => project.withArchitecture(configure))
      .start();
    h.withAuth(server.recordedAuthServerUrl(), 'directive-token', 'my-org');
    h.cwd.writeFile('directives.json', JSON.stringify({ create: [directive] }));
    return server;
  }

  it.each(
    [
      { project: 'other', create: [directive] },
      { projectKey: 'other', create: [directive] },
      { create: null },
      [{ ...directive, type: 'WRONG' }],
      [{ ...directive, fromNode: 'typo' }],
      [{ ...directive, ecosystem: 4 }],
      [{ ...directive, graphType: 'UNKNOWN' }],
      [{ ...directive, fromNodeKey: '' }],
      [{ ...directive, description: 4 }],
    ].map((value) => ({ value })),
  )(
    'rejects invalid or wrong-project input before Architecture requests: %j',
    async ({ value }) => {
      const server = await configured();
      h.cwd.writeFile(
        'directives.json',
        JSON.stringify(Array.isArray(value) ? { create: value } : value),
      );
      const result = await h.run('arch directives set -p shop --file directives.json');
      expect(result.exitCode).toBe(1);
      expect(
        server.getRecordedRequests().filter((r) => r.path.includes('/architecture/')),
      ).toHaveLength(0);
    },
  );

  it.each([
    { pageIndex: 1, total: 0, copies: 1 },
    { pageIndex: 2, total: 1, copies: 1 },
    { pageIndex: 1, total: 3, copies: 1 },
    { pageIndex: 1, total: 1, copies: 0 },
  ])('accepts count drift on display reads: %j', async ({ pageIndex, total, copies }) => {
    const saved = {
      ...directive,
      id: '00000000-0000-4000-8000-000000000001',
      projectId: 'shop-branch-id',
    };
    const server = await configured((api) =>
      api.withStatus(
        'project-directives',
        200,
        JSON.stringify({
          projectDirectives: Array.from({ length: copies }, () => saved),
          page: { pageIndex, pageSize: 100, total },
        }),
        'GET',
      ),
    );
    const result = await h.run(`arch directives get -p shop --page ${pageIndex} --page-size 100`);
    expect(result.exitCode).toBe(0);
    expect(server.getRecordedRequests().some((request) => request.method === 'POST')).toBe(false);
  });

  it.each([{ pageIndex: 1, total: 2, copies: 2 }])(
    'rejects inconsistent public pages on direct reads: %j',
    async ({ pageIndex, total, copies }) => {
      const saved = {
        ...directive,
        id: '00000000-0000-4000-8000-000000000001',
        projectId: 'shop-branch-id',
      };
      const server = await configured((api) =>
        api.withStatus(
          'project-directives',
          200,
          JSON.stringify({
            projectDirectives: Array.from({ length: copies }, () => saved),
            page: { pageIndex, pageSize: 100, total },
          }),
          'GET',
        ),
      );
      const result = await h.run(`arch directives get -p shop --page ${pageIndex} --page-size 100`);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('duplicate ids');
      expect(server.getRecordedRequests().some((request) => request.method === 'POST')).toBe(false);
    },
  );

  it('rejects an empty successful directives response', async () => {
    const server = await configured((api) => api.withStatus('project-directives', 200, '', 'GET'));
    const result = await h.run('arch directives get -p shop');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Invalid public directives page');
    expect(server.getRecordedRequests().some((request) => request.method === 'POST')).toBe(false);
  });

  it.each([0, -1, 1001])(
    'rejects an invalid page size %i without fetching a directives page',
    async (size) => {
      const server = await configured();
      const result = await h.run('arch directives get -p shop --page-size ' + size);
      expect(result.exitCode).toBe(1);
      expect(
        server.getRecordedRequests().filter((r) => r.path.includes('project-directives')),
      ).toHaveLength(0);
    },
  );

  it.each([400, 403, 429])(
    'relays a definite %i rejection without retrying or claiming an uncertain write',
    async (status) => {
      const server = await configured((api) =>
        api.withStatus('project-directives', status, '{"message":"Directive rejected"}', 'POST'),
      );
      const result = await h.run('arch directives set -p shop --file directives.json');
      expect(result.exitCode).toBe(1);
      expect(result.stderr).not.toContain('may already have been applied');
      expect(
        server
          .getRecordedRequests()
          .filter((r) => r.method === 'POST' && r.path.includes('project-directives')),
      ).toHaveLength(1);
    },
  );

  it.each(['malformed', 'wrong-node', 'server-error'])(
    'reports an uncertain %s response without retrying',
    async (kind) => {
      const response =
        kind === 'wrong-node'
          ? {
              ...directive,
              fromNodeKey: 'different',
              projectId: 'shop-branch-id',
              id: '00000000-0000-4000-8000-000000000001',
            }
          : {};
      const server = await configured((api) =>
        api.withStatus(
          'project-directives',
          kind === 'server-error' ? 500 : 201,
          JSON.stringify(response),
          'POST',
        ),
      );
      const result = await h.run('arch directives set -p shop --file directives.json');
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('attempted change may already have been applied');
      expect(
        server
          .getRecordedRequests()
          .filter((r) => r.method === 'POST' && r.path.includes('project-directives')),
      ).toHaveLength(1);
    },
  );

  it('reports confirmed IDs after a partial failure and does not roll back or retry', async () => {
    const server = await configured((api) => {
      const original = api.handle.bind(api);
      let posts = 0;
      api.handle = (resource, request) =>
        resource === 'project-directives' && request.method === 'POST' && ++posts === 2
          ? Response.json({ message: 'Missing architecture permission' }, { status: 403 })
          : original(resource, request);
    });
    h.cwd.writeFile(
      'directives.json',
      JSON.stringify({ create: [directive, { ...directive, type: 'MOVE_NODE' }] }),
    );
    const result = await h.run('arch directives set -p shop --file directives.json');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('stopped after 1 confirmed writes');
    expect(result.stderr).toMatch(/Created ids: [0-9a-f-]{36}/);
    const mutations = server
      .getRecordedRequests()
      .filter(
        (r) =>
          ['POST', 'PATCH', 'DELETE'].includes(r.method) && r.path.includes('project-directives'),
      );
    expect(mutations.map((r) => r.method)).toEqual(['POST', 'POST']);
    const read = await h.run('arch directives get -p shop --format json');
    expect(JSON.parse(read.stdout).directives).toHaveLength(1);
  });

  it.each([0, 2])(
    'refuses count drift before writes when the reported total is %i',
    async (total) => {
      const saved = {
        ...directive,
        id: '00000000-0000-4000-8000-000000000001',
        projectId: 'shop-branch-id',
      };
      const server = await configured((api) =>
        api.withStatus(
          'project-directives',
          200,
          JSON.stringify({
            projectDirectives: [saved],
            page: { pageIndex: 1, pageSize: 100, total },
          }),
          'GET',
        ),
      );
      for (const flag of ['', ' --dry-run']) {
        const result = await h.run('arch directives set -p shop --file directives.json' + flag);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain('Invalid public directives page');
      }
      expect(
        server.getRecordedRequests().filter((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method)),
      ).toHaveLength(0);
    },
  );

  it.each([null, [], 'directive', 1, true].map((value) => ({ value })))(
    'explains an invalid change-file root before requesting architecture: %j',
    async ({ value }) => {
      const server = await configured();
      h.cwd.writeFile('directives.json', JSON.stringify(value));
      const result = await h.run('arch directives set -p shop --file directives.json');
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        'The directive change file must be a JSON object. Nothing was changed.',
      );
      expect(
        server.getRecordedRequests().filter((r) => r.path.includes('/architecture/')),
      ).toHaveLength(0);
    },
  );

  it('refuses short pages before mutation even if later pages could make the declared total', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => ({
      ...directive,
      id: '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
      projectId: 'shop-branch-id',
    }));
    const server = await configured((api) => {
      const handle = api.handle.bind(api);
      api.handle = (resource, request) =>
        resource === 'project-directives' && request.method === 'GET'
          ? Response.json({
              projectDirectives:
                request.query.pageIndex === '1' ? rows.slice(0, 99) : rows.slice(99),
              page: { pageIndex: Number(request.query.pageIndex), pageSize: 100, total: 101 },
            })
          : handle(resource, request);
    });
    for (const flag of ['', ' --dry-run']) {
      const result = await h.run('arch directives set -p shop --file directives.json' + flag);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Invalid public directives page');
    }
    expect(
      server.getRecordedRequests().filter((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method)),
    ).toHaveLength(0);
  });

  it('refuses changed pagination totals before creating directives', async () => {
    const items: ProjectDirective[] = Array.from({ length: 100 }, (_, i) => ({
      ...directive,
      id: '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
      projectId: 'shop-branch-id',
    }));
    const server = await configured((api) => {
      const original = api.handle.bind(api);
      api.handle = (resource, request) =>
        resource === 'project-directives' && request.method === 'GET'
          ? Response.json({
              projectDirectives: items,
              page: {
                pageIndex: Number(request.query.pageIndex),
                pageSize: 100,
                total: request.query.pageIndex === '1' ? 201 : 200,
              },
            })
          : original(resource, request);
    });
    const result = await h.run('arch directives set -p shop --file directives.json');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('list changed while reading');
    expect(server.getRecordedRequests().filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it.each(['incomplete', 'wrong-project', 'missing-fields', 'duplicate-id'])(
    'refuses a %s public list before writing',
    async (kind) => {
      const item = {
        ...directive,
        id: '00000000-0000-4000-8000-000000000001',
        projectId: kind === 'wrong-project' ? 'another-project' : 'shop-branch-id',
      };
      const items =
        kind === 'missing-fields'
          ? [{}]
          : kind === 'incomplete'
            ? []
            : kind === 'duplicate-id'
              ? [item, item]
              : [item];
      const body = {
        projectDirectives: items,
        page: { pageIndex: 1, pageSize: 100, total: kind === 'incomplete' ? 1 : items.length },
      };
      const server = await configured((api) =>
        api.withStatus('project-directives', 200, JSON.stringify(body), 'GET'),
      );
      const result = await h.run('arch directives set -p shop --file directives.json');
      expect(result.exitCode).toBe(1);
      expect(server.getRecordedRequests().filter((r) => r.method === 'POST')).toHaveLength(0);
    },
  );
  it('sets CLI origin instead of copying exported fields and distinguishes an empty later page from an empty list', async () => {
    const server = await configured();
    h.cwd.writeFile(
      'directives.json',
      JSON.stringify({
        project: 'shop',
        create: [
          {
            ...directive,
            id: '00000000-0000-4000-8000-000000000999',
            projectId: 'shop-branch-id',
            origin: 'server-owned',
          },
        ],
      }),
    );
    const result = await h.run('arch directives set -p shop --file directives.json');
    expect(result.exitCode).toBe(0);
    const posts = server
      .getRecordedRequests()
      .filter((r) => r.method === 'POST' && r.path.includes('project-directives'));
    expect(posts).toHaveLength(1);
    const request = JSON.parse(posts[0].body!);
    expect(request).not.toHaveProperty('id');
    expect(request.origin).toBe('sonarqube-cli');
    expect(request.projectId).toBe('shop-branch-id');
    const read = await h.run('arch directives get -p shop --page 2 --page-size 1 --format text');
    expect(read.exitCode).toBe(0);
    expect(read.stdout).toContain('Page 2: 0 of 1 directives');
    expect(read.stdout).not.toContain('No directives are visible');
    expect(read.stdout).not.toContain('Use --page to continue');
  });
  it('reads a stored directive by id and preserves its fields', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    await configured((api) =>
      api.withDirectives([{ ...directive, id, projectId: 'shop-branch-id' }]),
    );
    const result = await h.run(`arch directives get -p shop --id ${id} --format json`);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).directive).toMatchObject({ ...directive, id });
  });

  it.each([
    { type: 'UNKNOWN' },
    { ecosystem: 'unknown' },
    { graphType: 'unknown' },
    { id: 'invalid' },
    { origin: 42 },
    { description: 42 },
    { graphPerspective: 42 },
    { projectId: '' },
    { fromNodeKey: '' },
  ])('rejects malformed stored fields without writing: %j', async (invalid) => {
    const id = '00000000-0000-4000-8000-000000000001';
    const saved = { ...directive, id, projectId: 'shop-branch-id', ...invalid };
    const server = await configured((api) =>
      api
        .withDirectives([{ ...directive, id, projectId: 'shop-branch-id' }])
        .withStatus('project-directives', 200, JSON.stringify(saved), 'GET'),
    );
    const result = await h.run(`arch directives get -p shop --id ${id}`);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain('was not found');
    expect(
      server.getRecordedRequests().some((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method)),
    ).toBe(false);
  });

  it('shows stored optional fields in JSON and both text read modes', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    await configured((api) =>
      api.withDirectives([
        {
          ...directive,
          id,
          projectId: 'shop-branch-id',
          graphPerspective: 'custom',
          description: 'Saved description',
          origin: 'web',
        },
      ]),
    );
    const json = await h.run(`arch directives get -p shop --id ${id} --format json`);
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout).directive).toMatchObject({
      graphPerspective: 'custom',
      description: 'Saved description',
      origin: 'web',
    });
    const single = await h.run(`arch directives get -p shop --id ${id} --format text`);
    expect(single.exitCode).toBe(0);
    expect(single.stdout).toContain(`${id}: REMOVE_EDGE app:a -> app:b`);
    const page = await h.run('arch directives get -p shop --format text');
    expect(page.exitCode).toBe(0);
    expect(page.stdout).toContain('[custom] app:a -> app:b');
  });

  it('reads populated pages and preserves pagination metadata', async () => {
    const rows = [1, 2].map((n) => ({
      ...directive,
      id: `00000000-0000-4000-8000-00000000000${n}`,
      projectId: 'shop-branch-id',
    }));
    await configured((api) => api.withDirectives(rows));
    for (const pageIndex of [1, 2]) {
      const read = await h.run(
        `arch directives get -p shop --page ${pageIndex} --page-size 1 --format json`,
      );
      expect(read.exitCode).toBe(0);
      const result = JSON.parse(read.stdout);
      expect(result.directives).toHaveLength(1);
      expect(result.directives[0]).toMatchObject(rows[pageIndex - 1]);
      expect(result.page).toEqual({ pageIndex, pageSize: 1, total: 2 });
    }
  });

  it.each(['wrong-project', 'wrong-id', 'missing-key'])(
    'rejects a mismatched or incomplete single directive: %s',
    async (kind) => {
      const id = '00000000-0000-4000-8000-000000000001';
      const saved = {
        ...directive,
        id,
        projectId: 'shop-branch-id',
        ...(kind === 'wrong-project' ? { projectId: 'different' } : {}),
        ...(kind === 'wrong-id' ? { id: '00000000-0000-4000-8000-000000000002' } : {}),
        ...(kind === 'missing-key' ? { fromNodeKey: null } : {}),
      };
      const server = await configured((api) =>
        api
          .withDirectives([{ ...directive, id, projectId: 'shop-branch-id' }])
          .withStatus('project-directives', 200, JSON.stringify(saved), 'GET'),
      );
      const result = await h.run(`arch directives get -p shop --id ${id}`);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        kind === 'missing-key' ? 'fromNodeKey' : 'different id or project',
      );
      expect(
        server.getRecordedRequests().filter((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method)),
      ).toHaveLength(0);
    },
  );

  it('refuses pagination together with an explicit id before requesting directives', async () => {
    const server = await configured();
    const result = await h.run(
      'arch directives get -p shop --id 00000000-0000-4000-8000-000000000001 --page 1',
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('Use either --id or pagination');
    expect(
      server.getRecordedRequests().filter((r) => r.path.includes('project-directives')),
    ).toHaveLength(0);
  });

  it.each([401, 403])(
    'relays read access failures without sending a mutation: %d',
    async (status) => {
      const server = await configured((api) =>
        api.withStatus('project-directives', status, '{"message":"Access denied"}', 'GET'),
      );
      expect((await h.run('arch directives get -p shop')).exitCode).not.toBe(0);
      expect(
        server.getRecordedRequests().filter((r) => ['POST', 'PATCH', 'DELETE'].includes(r.method)),
      ).toHaveLength(0);
    },
  );
});
