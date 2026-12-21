/**
 * @fileoverview Upstream failure classes on the wire for the three tools that
 * reach the portal: rate limits (a 429 and the client-side pacer shed), non-2xx
 * statuses, network failures, malformed and oversized bodies, stalls, and
 * cancellation. Each class is run against search_records, get_records and
 * list_files and must surface as the declared or baseline error, with the
 * declared recovery in the text.
 * @module tests/tools/upstream-failures.test.ts
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRecords } from '@/mcp-server/tools/definitions/get-records.tool.js';
import { listFiles } from '@/mcp-server/tools/definitions/list-files.tool.js';
import { searchRecords } from '@/mcp-server/tools/definitions/search-records.tool.js';
import { searchTriggerPaths } from '@/mcp-server/tools/definitions/search-trigger-paths.tool.js';
import {
  arriving,
  bodyBytes,
  type ContractResult,
  chunked,
  DEADLINE_MESSAGE,
  dataOf,
  disposeInstalledService,
  errorOf,
  installService,
  settle,
  type TricklePlan,
  textOf,
  trickleFetch,
} from '../fixtures/cern-opendata-harness.js';
import {
  collisionDatasetHit,
  emptySearchBody,
  filesRecordBody,
  HTML_ERROR_PAGE,
  jsonResponse,
  oversizedResponse,
  portalRoute,
  recordBody,
  SYNTAX_ERROR_BODY,
  searchBody,
  syntheticHits,
} from '../fixtures/cern-opendata-upstream.js';

const MiB = 1024 * 1024;

interface Target {
  /** The body a healthy upstream answers the request with. */
  healthy: (request: Request) => unknown;
  /** Input number `n`: a distinct upstream request each time (no cache hits). */
  input: (n: number) => unknown;
  /** Byte ceiling of the route the tool reads. */
  limitBytes: number;
  name: string;
  /** The reason a 200 over the ceiling fails with: a search the caller can shrink, or an unreadable record. */
  overCeiling: 'response_too_large' | 'upstream_unreadable';
  route: (respond: Parameters<typeof portalRoute>[1]) => ReturnType<typeof portalRoute>;
  tool: string;
}

const searchRoute = (respond: Parameters<typeof portalRoute>[1]) =>
  portalRoute('/api/records/', respond);
const recordRoute = (respond: Parameters<typeof portalRoute>[1]) =>
  portalRoute(/^\/api\/records\/\d+$/, respond);

const TARGETS: Target[] = [
  {
    name: 'search_records',
    tool: 'cern_opendata_search_records',
    route: searchRoute,
    healthy: () => emptySearchBody,
    limitBytes: 64 * MiB,
    overCeiling: 'response_too_large',
    input: (n) => ({ query: `q${n}` }),
  },
  {
    name: 'get_records',
    tool: 'cern_opendata_get_records',
    route: searchRoute,
    healthy: () => emptySearchBody,
    limitBytes: 64 * MiB,
    overCeiling: 'response_too_large',
    input: (n) => ({ ids: [String(1000 + n)] }),
  },
  {
    name: 'list_files',
    tool: 'cern_opendata_list_files',
    route: recordRoute,
    healthy: (request) =>
      recordBody({
        ...filesRecordBody.metadata,
        recid: new URL(request.url).pathname.slice('/api/records/'.length),
      }),
    limitBytes: 32 * MiB,
    overCeiling: 'upstream_unreadable',
    input: (n) => ({ recid: String(1000 + n) }),
  },
];

const DEFINITIONS = {
  cern_opendata_search_records: searchRecords,
  cern_opendata_get_records: getRecords,
  cern_opendata_list_files: listFiles,
} as const;

function call(target: Target, n = 0, signal?: AbortSignal): Promise<ContractResult> {
  const definition = DEFINITIONS[target.tool as keyof typeof DEFINITIONS];
  return runToolContract(
    definition as typeof searchRecords,
    target.input(n) as never,
    signal ? { context: { signal } } : undefined,
  );
}

async function settled(target: Target, n = 0, signal?: AbortSignal): Promise<ContractResult> {
  const outcome = await settle(() => call(target, n, signal));
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  disposeInstalledService();
});

describe.each(TARGETS)('$name: upstream failures on the wire', (target) => {
  it('maps a 429 to rate_limited with retryAfter and the declared recovery, without retrying', async () => {
    const { http } = installService([
      target.route(() => new Response('', { status: 429, headers: { 'retry-after': '60' } })),
    ]);
    const result = await settled(target);
    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({ reason: 'rate_limited', retryAfter: 60 });
    const text = textOf(result);
    expect(text).toContain('Recovery: Wait the retryAfter seconds');
    expect(text).toContain(`call ${target.tool} again`);
    expect(text).toContain('reason rate_limited');
    expect(text).toContain('retry after 60');
    expect(http.calls).toHaveLength(1);
  });

  it('sheds the 51st request inside a minute as rate_limited before any request', async () => {
    const { http } = installService([
      target.route((request) => jsonResponse(target.healthy(request))),
    ]);
    for (let n = 0; n < 50; n++) {
      expect((await call(target, n)).isError, `call ${n}`).toBeFalsy();
    }
    expect(http.calls).toHaveLength(50);
    const outcome = await settle(() => call(target, 50), 100);
    if (!outcome.ok) throw outcome.error;
    const result = outcome.value;
    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RateLimited);
    expect(errorOf(result).data).toMatchObject({ reason: 'rate_limited', retryAfter: 60 });
    expect(textOf(result)).toContain('local pacing or cooldown');
    expect(textOf(result)).not.toContain('budget for CERN Open Data');
    expect(http.calls).toHaveLength(50);
  });

  it('fails a persistent 503 as ServiceUnavailable after three attempts', async () => {
    const { http } = installService([target.route(() => new Response('down', { status: 503 }))]);
    const result = await settled(target);
    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(http.calls).toHaveLength(3);
  });

  it('recovers when a 502 is followed by a healthy answer', async () => {
    let calls = 0;
    const { http } = installService([
      target.route((request) =>
        ++calls === 1
          ? new Response('bad gateway', { status: 502 })
          : jsonResponse(target.healthy(request)),
      ),
    ]);
    const result = await settled(target);
    expect(result.isError).toBeFalsy();
    expect(http.calls).toHaveLength(2);
  });

  it('fails a refused connection as ServiceUnavailable, naming the portal, after three attempts', async () => {
    const fetchFake = vi.fn(() => Promise.reject(new TypeError('fetch failed')));
    installService([], { fetch: fetchFake as unknown as typeof fetch });
    const result = await settled(target);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(errorOf(result).message).toContain('Could not reach CERN Open Data');
    expect(fetchFake).toHaveBeenCalledTimes(3);
  });

  it('maps an HTML body on a 200 to upstream_unreadable, retried, with the declared recovery', async () => {
    const { http } = installService([
      target.route(() => new Response(HTML_ERROR_PAGE, { status: 200 })),
    ]);
    const result = await settled(target);
    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'upstream_unreadable' });
    expect(error.data).not.toMatchObject({ retryable: false });
    expect(textOf(result)).toContain(`Recovery: Call ${target.tool} again in a minute`);
    expect(http.calls).toHaveLength(3);
  });

  it('maps JSON without the expected envelope to upstream_unreadable', async () => {
    installService([target.route(() => jsonResponse({ unexpected: true }))]);
    const result = await settled(target);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(errorOf(result).data).toMatchObject({ reason: 'upstream_unreadable' });
  });

  it('maps an empty 200 body to upstream_unreadable', async () => {
    installService([target.route(() => new Response('', { status: 200 }))]);
    expect(errorOf(await settled(target)).data).toMatchObject({ reason: 'upstream_unreadable' });
  });

  it('maps a declared content-length over the ceiling to its non-retryable reason, without reading it', async () => {
    const { http } = installService([
      target.route(
        () =>
          new Response('{}', {
            status: 200,
            headers: { 'content-length': String(target.limitBytes + 1) },
          }),
      ),
    ]);
    const result = await settled(target);
    const error = errorOf(result);
    if (target.overCeiling === 'response_too_large') {
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.data).toMatchObject({
        reason: 'response_too_large',
        retryable: false,
        declared_bytes: target.limitBytes + 1,
        received_bytes: 0,
        ceiling_bytes: target.limitBytes,
      });
    } else {
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({
        reason: 'upstream_unreadable',
        retryable: false,
        limitBytes: target.limitBytes,
      });
    }
    expect(textOf(result)).toContain(`reason ${target.overCeiling}`);
    expect(textOf(result)).toContain('not retryable');
    expect(http.calls).toHaveLength(1);
  });

  it('stops a stalled portal at the call deadline as a Timeout', async () => {
    const hanging = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    installService([], { fetch: hanging as unknown as typeof fetch });
    const result = await settled(target);
    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.Timeout);
  });

  it('reports a cancelled call as RequestCancelled without a request', async () => {
    const { http } = installService([
      target.route((request) => jsonResponse(target.healthy(request))),
    ]);
    const controller = new AbortController();
    controller.abort(new Error('client left'));
    const result = await settled(target, 0, controller.signal);
    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(http.calls).toHaveLength(0);
  });
});

describe('search_records: a 500 on every attempt', () => {
  /** A search route answering each request with the next status in `statuses`, then the last one. */
  function answering(...statuses: number[]) {
    let calls = 0;
    return installService([
      searchRoute(() => {
        const status = statuses[Math.min(calls++, statuses.length - 1)] ?? 200;
        if (status === 200) return jsonResponse(emptySearchBody);
        if (status === 400) return jsonResponse(SYNTAX_ERROR_BODY, { status });
        return new Response('<html>Internal Server Error</html>', { status });
      }),
    ]);
  }

  const searchWith = async (input: Record<string, unknown>) => {
    const outcome = await settle(() => runToolContract(searchRecords, input as never));
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  };

  it('fails a search with query as query_server_error, carrying the original data and pointing at the query', async () => {
    const { http } = answering(500);
    const result = await searchWith({ query: 'title:' });
    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({
      reason: 'query_server_error',
      status: 500,
      retryAttempts: 3,
    });
    expect(error.data).not.toHaveProperty('retryable');
    expect(error.data).not.toHaveProperty('body');
    expect(error.data).not.toHaveProperty('responseBody');
    expect(error.message).toBe(
      'CERN Open Data answered HTTP 500 to all 3 attempts at this search, as it does for some malformed queries.',
    );
    const text = textOf(result);
    expect(text).toContain(
      'Recovery: Check query for an operator or field name with nothing after it',
    );
    expect(text).toContain('call cern_opendata_search_records again in a minute');
    expect(text).toContain('reason query_server_error');
    expect(http.calls).toHaveLength(3);
  });

  it('keeps the baseline ServiceUnavailable for a search without query', async () => {
    const { http } = answering(500);
    const result = await searchWith({ experiment: 'CMS' });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ status: 500, retryAttempts: 3 });
    expect(error.data).not.toHaveProperty('body');
    expect(error.data).not.toHaveProperty('responseBody');
    expect(textOf(result)).not.toContain('<html>Internal Server Error</html>');
    expect(error.data).not.toHaveProperty('reason');
    expect(http.calls).toHaveLength(3);
  });

  it.each([
    ['a 500 then a 503', [500, 500, 503]],
    ['a 503 then 500s', [503, 500, 500]],
  ])(
    'keeps the baseline ServiceUnavailable when not every attempt answers 500: %s',
    async (_case, statuses) => {
      const { http } = answering(...statuses);
      const error = errorOf(await searchWith({ query: 'title:' }));
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).not.toHaveProperty('reason');
      expect(http.calls).toHaveLength(3);
    },
  );

  it('still maps a 400 on a later attempt to invalid_query', async () => {
    const { http } = answering(500, 500, 400);
    const error = errorOf(await searchWith({ query: 'title:' }));
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({
      reason: 'invalid_query',
      upstreamMessage: 'The syntax of the search query is invalid.',
    });
    expect(http.calls).toHaveLength(3);
  });

  it('returns the page when a retry after a 500 succeeds', async () => {
    const { http } = answering(500, 200);
    expect((await searchWith({ query: 'title:x' })).isError).toBeFalsy();
    expect(http.calls).toHaveLength(2);
  });

  it.each([
    ['get_records', () => runToolContract(getRecords, { ids: ['6004'] } as never)],
    [
      'search_trigger_paths',
      () => runToolContract(searchTriggerPaths as never, { path: 'HLT_IsoMu24' } as never),
    ],
  ])('leaves %s on the baseline ServiceUnavailable', async (_tool, call) => {
    const { http } = answering(500);
    const outcome = await settle(call);
    if (!outcome.ok) throw outcome.error;
    const error = errorOf(outcome.value);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ status: 500, retryAttempts: 3 });
    expect(error.data).not.toHaveProperty('reason');
    expect(http.calls).toHaveLength(3);
  });
});

describe('search_records: a streamed body over the 64 MiB ceiling', () => {
  it('maps it to non-retryable response_too_large after one request, its undeclared length left out', async () => {
    const { http } = installService([searchRoute(() => oversizedResponse(64 * MiB))]);
    const result = await settled(TARGETS[0] as Target);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({
      reason: 'response_too_large',
      retryable: false,
      limit: 10,
      page: 1,
      received_bytes: 64 * MiB + 1,
      ceiling_bytes: 64 * MiB,
      suggested_limit: 2,
      suggested_page: 1,
    });
    expect(error.data).not.toHaveProperty('declared_bytes');
    expect(error.message).toBe(
      `CERN Open Data sent more than the 64 MiB this server reads for one search for page 1 at limit 10; reading stopped at ${64 * MiB + 1} bytes. Call cern_opendata_search_records again with limit 2 and page 1, which starts at the same match.`,
    );
    expect(http.calls).toHaveLength(1);
  });
});

describe('list_files: a streamed body over the 32 MiB ceiling', () => {
  it('maps it to non-retryable upstream_unreadable after one request', async () => {
    const { http } = installService([
      recordRoute(() => new Response('x'.repeat(32 * MiB + 1), { status: 200 })),
    ]);
    const result = await settled(TARGETS[2] as Target);
    expect(errorOf(result).data).toMatchObject({
      reason: 'upstream_unreadable',
      retryable: false,
      limitBytes: 32 * MiB,
    });
    expect(http.calls).toHaveLength(1);
  });
});

/** Run `definition` with `input` on a service whose every request `plan` answers. */
async function callWith(
  definition: typeof searchRecords | typeof getRecords,
  input: Record<string, unknown>,
  plan: (request: number) => TricklePlan,
): Promise<{ requests: number; result: ContractResult }> {
  const http = trickleFetch((request) => plan(request));
  installService([], { fetch: http.fetch });
  const outcome = await settle(() =>
    runToolContract(definition as typeof searchRecords, input as never),
  );
  if (!outcome.ok) throw outcome.error;
  return { result: outcome.value, requests: http.startedAt.length };
}

it('reports a server slot timeout with search recovery on both surfaces', async () => {
  const http = trickleFetch(() => ({
    chunks: chunked(bodyBytes(emptySearchBody), 5, 5_000, 5_000),
    end: true,
  }));
  installService([], { fetch: http.fetch });
  const calls = Promise.all(
    Array.from({ length: 6 }, (_, i) => runToolContract(searchRecords, { query: `q${i}` })),
  );
  await vi.advanceTimersByTimeAsync(25_000);
  for (const result of (await calls).slice(4)) {
    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'rate_limited',
      retryAfter: 20,
      recovery: { hint: expect.stringContaining('call cern_opendata_search_records again') },
    });
    expect(error.message).toContain('timed out waiting for a server slot');
    const text = textOf(result);
    expect(text).toContain(error.message);
    expect(text).toContain('retry after 20');
    expect(text).toContain('call cern_opendata_search_records again');
    expect(text).not.toContain('is spent');
  }
});

describe('search_records: a page too large for one call', () => {
  it.each([
    [999, 2, 111, 90],
    [333, 3, 74, 135],
  ])('resumes limit %i page %i and covers the window tail', async (limit, page, size, last) => {
    const { result } = await callWith(
      searchRecords,
      { query: 'Higgs', limit, page },
      () => new Response('{}', { headers: { 'content-length': String(256 * MiB) } }),
    );
    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'response_too_large',
      suggested_limit: size,
      suggested_page: 10,
    });
    expect(error.message).toContain(`limit ${size} and page 10, which starts at the same match`);
    expect(textOf(result)).toContain(error.message);
    const tail = await callWith(searchRecords, { query: 'Higgs', limit: size, page: last }, () =>
      Response.json(searchBody(syntheticHits(size), { total: 11_000 })),
    );
    const guidance =
      'For matches 9991–10000, call cern_opendata_search_records again with limit 10 and page 1000';
    expect(tail.result.structuredContent).toMatchObject({
      has_more: false,
      truncated: true,
      notice: expect.stringContaining(guidance),
    });
    expect(textOf(tail.result, 1)).toContain(guidance);
  });

  it('fails response_too_large naming the limit, both byte counts and a smaller page at the same match', async () => {
    const { result, requests } = await callWith(
      searchRecords,
      { query: 'Higgs', limit: 1000, page: 3 },
      () => arriving(10_000_000, 40_000_000),
    );
    expect(requests).toBe(1);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({
      reason: 'response_too_large',
      retryable: false,
      limit: 1000,
      page: 3,
      declared_bytes: 40_000_000,
      received_bytes: 10_000_000,
      suggested_limit: 250,
      suggested_page: 9,
    });
    expect(error.data).not.toHaveProperty('ceiling_bytes');
    expect(error.data).not.toHaveProperty('requested_limit');
    expect(error.message).toBe(
      "CERN Open Data was still sending page 3 at limit 1000 when this call's 50 s budget ran out: 10000000 of its 40000000 bytes had arrived. Call cern_opendata_search_records again with limit 250 and page 9, which starts at the same match.",
    );
    const text = textOf(result);
    expect(text).toContain(error.message);
    expect(text).toContain(
      'Recovery: Call cern_opendata_search_records again with limit and page set to suggested_limit and suggested_page',
    );
    expect(text).toContain('reason response_too_large');
    expect(text).toContain('not retryable');
    expect(text).not.toContain('call again in a minute');
  });

  it('names the applied and the requested limit when a larger one was clamped', async () => {
    const { result } = await callWith(searchRecords, { query: 'Higgs', limit: 99999 }, () =>
      arriving(10_000_000, 40_000_000),
    );
    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'response_too_large',
      limit: 1000,
      requested_limit: 99999,
      page: 1,
      suggested_limit: 250,
      suggested_page: 1,
    });
    expect(error.message).toContain('page 1 at limit 1000 (the maximum; 99999 was requested) when');
  });

  it('names no smaller limit at limit 1 and points to filters', async () => {
    const { result } = await callWith(searchRecords, { query: 'Higgs', limit: 1, page: 7 }, () =>
      arriving(49_000, 2_624_319),
    );
    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'response_too_large',
      limit: 1,
      page: 7,
      declared_bytes: 2_624_319,
      received_bytes: 49_000,
    });
    expect(error.data).not.toHaveProperty('suggested_limit');
    expect(error.data).not.toHaveProperty('suggested_page');
    expect(error.message).toBe(
      "CERN Open Data was still sending page 7 at limit 1 when this call's 50 s budget ran out: 49000 of its 2624319 bytes had arrived. Limit 1 is the smallest page; narrow the search with filters such as experiment, type, file_type or year_from.",
    );
    expect(textOf(result)).not.toContain('call again in a minute');
  });

  it('reports a length the portal did not declare as unknown and sizes the smaller page at a quarter', async () => {
    const { result } = await callWith(searchRecords, { query: 'Higgs', limit: 100, page: 2 }, () =>
      arriving(49_000),
    );
    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'response_too_large',
      limit: 100,
      page: 2,
      received_bytes: 49_000,
      suggested_limit: 25,
      suggested_page: 5,
    });
    expect(error.data).not.toHaveProperty('declared_bytes');
    expect(error.message).toBe(
      "CERN Open Data was still sending page 2 at limit 100 when this call's 50 s budget ran out: 49000 bytes had arrived, of a length it did not declare. Call cern_opendata_search_records again with limit 25 and page 5, which starts at the same match.",
    );
  });

  it('fails a declared length over the 64 MiB ceiling at once, sizing the smaller page from the ceiling', async () => {
    const { result, requests } = await callWith(
      searchRecords,
      { query: 'Higgs', limit: 1000 },
      () => new Response('{}', { headers: { 'content-length': String(128 * MiB) } }),
    );
    expect(requests).toBe(1);
    const error = errorOf(result);
    expect(error.data).toMatchObject({
      reason: 'response_too_large',
      limit: 1000,
      page: 1,
      declared_bytes: 128 * MiB,
      received_bytes: 0,
      ceiling_bytes: 64 * MiB,
      suggested_limit: 500,
      suggested_page: 1,
    });
    expect(error.message).toBe(
      `CERN Open Data declared ${128 * MiB} bytes for page 1 at limit 1000, more than the 64 MiB this server reads for one search, so none of it was read. Call cern_opendata_search_records again with limit 500 and page 1, which starts at the same match.`,
    );
  });

  it('returns the hits of a page whose body arrives over 40 s, from one request', async () => {
    const { result, requests } = await callWith(
      searchRecords,
      { query: 'Higgs', limit: 3 },
      () => ({
        chunks: chunked(
          bodyBytes(searchBody(syntheticHits(3), { total: 16_635 })),
          40,
          1_000,
          1_000,
        ),
        end: true,
      }),
    );
    expect(requests).toBe(1);
    expect(dataOf<{ hits: unknown[] }>(result).hits).toHaveLength(3);
  });

  it('keeps retry_deadline_exceeded and its retry wording when headers never arrive', async () => {
    const { result, requests } = await callWith(searchRecords, { query: 'Higgs' }, () => 'hang');
    expect(requests).toBe(2);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({ reason: 'retry_deadline_exceeded' });
    expect(error.message).toBe(DEADLINE_MESSAGE);
  });
});

describe('get_records: records too large for one call', () => {
  const slugs = ['a-line', 'b-line', 'c-line', 'd-line'];

  it('fails response_too_large naming the ids looked up and a smaller count', async () => {
    const { result, requests } = await callWith(getRecords, { ids: slugs }, () =>
      arriving(4_539_643, 9_079_286),
    );
    expect(requests).toBe(1);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({
      reason: 'response_too_large',
      retryable: false,
      ids: 4,
      declared_bytes: 9_079_286,
      received_bytes: 4_539_643,
      suggested_ids: 2,
    });
    expect(error.message).toBe(
      "CERN Open Data was still sending the records for 4 identifiers when this call's 50 s budget ran out: 4539643 of its 9079286 bytes had arrived. Call cern_opendata_get_records with at most 2 identifiers per call.",
    );
    const text = textOf(result);
    expect(text).toContain(error.message);
    expect(text).toContain(
      'Recovery: Call cern_opendata_get_records again with at most suggested_ids identifiers per call',
    );
    expect(text).toContain('reason response_too_large');
    expect(text).not.toContain('call again in a minute');
  });

  it('names no smaller count for one id', async () => {
    const { result } = await callWith(getRecords, { ids: ['stripping21-b2xmumu-line'] }, () =>
      arriving(49_000, 2_624_319),
    );
    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'response_too_large', ids: 1 });
    expect(error.data).not.toHaveProperty('suggested_ids');
    expect(error.message).toBe(
      "CERN Open Data was still sending the record for 1 identifier when this call's 50 s budget ran out: 49000 of its 2624319 bytes had arrived. One identifier is the fewest a call looks up, so read this record on https://opendata.cern.ch instead.",
    );
  });

  it('returns a record whose search body arrives over 40 s, from one request', async () => {
    const { result, requests } = await callWith(getRecords, { ids: ['6004'] }, () => ({
      chunks: chunked(bodyBytes(searchBody([collisionDatasetHit])), 40, 1_000, 1_000),
      end: true,
    }));
    expect(requests).toBe(1);
    expect(dataOf<{ records: { id: string }[] }>(result).records).toHaveLength(1);
  });
});
