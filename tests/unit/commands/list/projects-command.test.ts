/**
 * Tests for projects search command logic
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { ResolvedAuth } from '@/core/auth/auth-resolver.ts';
import { createCliRuntime } from '@/core/commands/cli-runtime.ts';
import { CommandAuthenticatedInvocationContext } from '@/core/commands/invocation-context.ts';
import { errAsync, okAsync, type ResultAsync } from '@/core/result.ts';
import type { HttpClientError } from '@/core/server/errors.ts';
import { SonarHttpClient } from '@/core/server/http-client.ts';
import { MAX_PAGE_SIZE } from '@/core/server/projects.ts';
import type { ProjectsSearchResponse } from '@/core/server/types.ts';

import { listProjects, ListProjectsOptions } from '../../../../src/commands/list/projects.ts';
import { FakeConsole } from '../../../_common/fake-console.ts';

const DEFAULT_OPTIONS: ListProjectsOptions = {
  page: 1,
  pageSize: 500,
};

const mockAuth = new ResolvedAuth({
  token: 'test-token',
  serverUrl: 'https://sonar.example.com',
  connectionType: 'on-premise',
  source: 'state' as const,
});

let fake: FakeConsole;
let mockCtx: CommandAuthenticatedInvocationContext;
let httpClient: SonarHttpClient;

function makeProjectsResponse(
  components: { key: string; name: string }[],
  pageIndex = 1,
  pageSize = 500,
  total = components.length,
): ResultAsync<ProjectsSearchResponse, HttpClientError> {
  return okAsync({ paging: { pageIndex, pageSize, total }, components });
}

beforeEach(() => {
  fake = new FakeConsole();
  httpClient = new SonarHttpClient(mockAuth.serverUrl, mockAuth.token);
  mockCtx = new CommandAuthenticatedInvocationContext(
    mockAuth,
    fake,
    undefined,
    createCliRuntime({ httpClientFactory: () => httpClient }),
  );
});

describe('projectsSearchCommand', () => {
  let getSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    getSpy = spyOn(SonarHttpClient.prototype, 'get').mockReturnValue(makeProjectsResponse([]));
  });

  afterEach(() => {
    getSpy.mockRestore();
  });

  describe('error conditions', () => {
    it('returns an error result when page size is not positive', async () => {
      expect(await listProjects({ page: 1, pageSize: 0 }, mockCtx)).toBeErrWith(
        `Invalid --page-size option: '0'. Must be an integer between 1 and 500`,
      );
    });

    it('returns an error result when page is not positive', async () => {
      expect(await listProjects({ page: 0, pageSize: 500 }, mockCtx)).toBeErrWith(
        `Invalid --page option: '0'. Must be an integer >= 1`,
      );
    });

    it('returns an error result when page size exceeds the maximum', async () => {
      expect(await listProjects({ page: 1, pageSize: MAX_PAGE_SIZE + 1 }, mockCtx)).toBeErrWith(
        `Invalid --page-size option: '${MAX_PAGE_SIZE + 1}'. Must be an integer between 1 and 500`,
      );
    });

    it('propagates API errors', async () => {
      getSpy.mockReturnValue(errAsync(new Error('SonarQube API error: 401 Unauthorized')));

      expect(await listProjects(DEFAULT_OPTIONS, mockCtx)).toBeErrWith(
        'SonarQube API error: 401 Unauthorized',
      );
    });

    it('returns an error result for an invalid format', async () => {
      expect(await listProjects({ ...DEFAULT_OPTIONS, format: 'xml' }, mockCtx)).toBeErrWith(
        "Invalid format: 'xml'. Must be one of: json, table",
      );
    });
  });

  describe('successful execution', () => {
    it('prints JSON with empty projects array when no results', async () => {
      expect(await listProjects(DEFAULT_OPTIONS, mockCtx)).toBeOkWith(undefined);

      const prints = fake.calls
        .filter((c) => c.method === 'print')
        .map((c) => JSON.parse(String(c.args[0])) as Record<string, unknown>);
      expect(prints).toHaveLength(1);
      const first = prints[0] as {
        projects: unknown;
        paging: { total: number; hasNextPage: boolean };
      };
      expect(first.projects).toEqual([]);
      expect(first.paging.total).toBe(0);
      expect(first.paging.hasNextPage).toBe(false);
    });

    it('prints JSON with mapped projects (key and name only)', async () => {
      getSpy.mockReturnValue(
        makeProjectsResponse([
          { key: 'proj-1', name: 'Project One' },
          { key: 'proj-2', name: 'Project Two' },
        ]),
      );

      await listProjects(DEFAULT_OPTIONS, mockCtx);

      const prints = fake.calls
        .filter((c) => c.method === 'print')
        .map((c) => JSON.parse(String(c.args[0])) as Record<string, unknown>);
      expect((prints[0] as { projects: unknown }).projects).toEqual([
        { key: 'proj-1', name: 'Project One' },
        { key: 'proj-2', name: 'Project Two' },
      ]);
    });

    it('includes correct paging metadata with hasNextPage=true when more pages exist', async () => {
      getSpy.mockReturnValue(
        makeProjectsResponse([{ key: 'proj-1', name: 'Project One' }], 1, 1, 5),
      );

      await listProjects({ pageSize: 1, page: 1 }, mockCtx);

      const prints = fake.calls
        .filter((c) => c.method === 'print')
        .map((c) => JSON.parse(String(c.args[0])) as Record<string, unknown>);
      expect((prints[0] as { paging: unknown }).paging).toEqual({
        pageIndex: 1,
        pageSize: 1,
        total: 5,
        hasNextPage: true,
      });
    });

    it('includes correct paging metadata with hasNextPage=false on the last page', async () => {
      getSpy.mockReturnValue(
        makeProjectsResponse([{ key: 'proj-1', name: 'Project One' }], 2, 1, 2),
      );

      await listProjects({ pageSize: 1, page: 2 }, mockCtx);

      const prints = fake.calls
        .filter((c) => c.method === 'print')
        .map((c) => JSON.parse(String(c.args[0])) as Record<string, unknown>);
      expect((prints[0] as { paging: { hasNextPage: boolean } }).paging.hasNextPage).toBe(false);
    });

    it('prints a table when format is table', async () => {
      getSpy.mockReturnValue(
        makeProjectsResponse([
          { key: 'proj-1', name: 'Project One' },
          { key: 'proj-2', name: 'Project Two' },
        ]),
      );

      await listProjects({ ...DEFAULT_OPTIONS, format: 'table' }, mockCtx);

      const prints = fake.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
      expect(prints).toHaveLength(1);
      expect(prints[0]).toContain('KEY');
      expect(prints[0]).toContain('NAME');
      expect(prints[0]).toContain('proj-1');
      expect(prints[0]).toContain('Project One');
    });

    it('prints "No projects found" for an empty table result', async () => {
      await listProjects({ ...DEFAULT_OPTIONS, format: 'table' }, mockCtx);

      const prints = fake.calls.filter((c) => c.method === 'print').map((c) => String(c.args[0]));
      expect(prints).toEqual(['No projects found']);
    });

    it('passes query option to the API', async () => {
      let capturedParams: Record<string, unknown> | undefined;
      getSpy.mockImplementation(
        (
          _endpoint: string,
          params?: Record<string, unknown>,
        ): ResultAsync<ProjectsSearchResponse, HttpClientError> => {
          capturedParams = params;
          return makeProjectsResponse([]);
        },
      );

      await listProjects({ query: 'my-project', ...DEFAULT_OPTIONS }, mockCtx);

      expect(capturedParams?.q).toBe('my-project');
    });

    it('passes page option to the API', async () => {
      let capturedParams: Record<string, unknown> | undefined;
      getSpy.mockImplementation(
        (
          _endpoint: string,
          params?: Record<string, unknown>,
        ): ResultAsync<ProjectsSearchResponse, HttpClientError> => {
          capturedParams = params;
          return makeProjectsResponse([]);
        },
      );

      await listProjects({ page: 3, pageSize: 500 }, mockCtx);

      expect(capturedParams?.p).toBe(3);
    });

    it('passes page size option to the API', async () => {
      let capturedParams: Record<string, unknown> | undefined;
      getSpy.mockImplementation(
        (
          _endpoint: string,
          params?: Record<string, unknown>,
        ): ResultAsync<ProjectsSearchResponse, HttpClientError> => {
          capturedParams = params;
          return makeProjectsResponse([]);
        },
      );

      await listProjects({ page: 1, pageSize: 50 }, mockCtx);

      expect(capturedParams?.ps).toBe(50);
    });

    /** Runs a search against a transport built from `auth`, so `isCloud` matches the connection. */
    async function captureParamsFor(
      auth: ResolvedAuth,
    ): Promise<Record<string, unknown> | undefined> {
      const client = new SonarHttpClient(auth.serverUrl, auth.token);
      const clientGetSpy: ReturnType<typeof spyOn> = spyOn(client, 'get');
      let capturedParams: Record<string, unknown> | undefined;
      clientGetSpy.mockImplementation(
        (
          _endpoint: string,
          params?: Record<string, unknown>,
        ): ResultAsync<ProjectsSearchResponse, HttpClientError> => {
          capturedParams = params;
          return makeProjectsResponse([]);
        },
      );

      await listProjects(
        DEFAULT_OPTIONS,
        new CommandAuthenticatedInvocationContext(
          auth,
          new FakeConsole(),
          undefined,
          createCliRuntime({ httpClientFactory: () => client }),
        ),
      );

      return capturedParams;
    }

    it('passes organization key for SonarCloud connections', async () => {
      const params = await captureParamsFor(
        new ResolvedAuth({
          token: 'cloud-token',
          serverUrl: 'https://sonarcloud.io',
          orgKey: 'my-org',
          connectionType: 'cloud',
          source: 'state' as const,
        }),
      );

      expect(params?.organization).toBe('my-org');
    });

    it('does not pass organization key for on-premise connections', async () => {
      expect((await captureParamsFor(mockAuth))?.organization).toBeUndefined();
    });
  });
});
