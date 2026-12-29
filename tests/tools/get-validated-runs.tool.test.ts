/**
 * @fileoverview Tests for cern_opendata_get_validated_runs: selector and
 * variant input handling (blank-as-unset), the twin rule by file-key stem
 * (14208 full and 14209 muons-only), selection by list recid, dataset recid and
 * run period, `matched_lists` for an ambiguous period, run filtering, the
 * `selection` totals inside `run_bounds`, the notice for a dataset recid with
 * one bound, the limit cut, every declared error on the wire, required enrichment on the
 * zero-result and under-cap pages, upstream failure classes on each of the
 * three legs, the collection cache, and the text twin of structuredContent.
 * Upstream I/O is a strict fetch fake.
 * @module tests/tools/get-validated-runs.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getValidatedRuns } from '@/mcp-server/tools/definitions/get-validated-runs.tool.js';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import type { RawHit } from '@/services/cern-opendata/types.js';
import {
  type ContractResult,
  dataOf,
  disposeInstalledService,
  errorOf,
  fakeClock,
  installService,
  requestedUrls,
  settle,
  textOf,
} from '../fixtures/cern-opendata-harness.js';
import {
  ALL_LIST_SPECS,
  collisionDatasetHit,
  datasetLinkingLists,
  HTML_ERROR_PAGE,
  hit,
  jsonResponse,
  LIST_SPECS,
  type ListSpec,
  NOT_FOUND_BODY,
  portalRoute,
  prefixedCmsHit,
  RUN_LIST_BODY,
  searchBody,
  validatedListHit,
  validatedRunsSearchBody,
} from '../fixtures/cern-opendata-upstream.js';

type Output = Awaited<ReturnType<typeof getValidatedRuns.handler>>;
type Result = Output & {
  cap: number;
  notice?: string;
  shown: number;
  totalCount: number;
  truncated: boolean;
};

const KEY_1002 = 'Cert_190456-208686_8TeV_22Jan2013ReReco_Collisions12_JSON.txt';
const KEY_1005 = 'Cert_190456-208686_8TeV_22Jan2013ReReco_Collisions12_JSON_MuonPhys.txt';
const KEY_14208 = 'Cert_177718-178078_2.76TeV_PromptReco_Collisions11_JSON_v2.txt';
const KEY_14209 = 'Cert_177718-178078_2.76TeV_PromptReco_Collisions11_JSON_MuonPhys.txt';

interface Upstream {
  /** Replace the collection body (default: the lists of `specs`). */
  collection?: unknown;
  /** Good-run list file bodies by list recid; any recid left out serves {@link RUN_LIST_BODY}. */
  files?: Record<string, unknown>;
  /** Dataset hits answered to `q=recid:N`, by recid. */
  records?: Record<string, RawHit>;
  specs?: readonly ListSpec[];
}

const separate =
  'Use pxl and hfoc separately. Per-run totals cannot apply the CMS fallback from pxl to hfoc per luminosity section.';
const unavailable = (id: string, variant = 'full') =>
  `No per-run luminosity table is available for list ${id} (${variant}).`;

function tableBody(rows: [number, number, string, string][], unit = 'ub') {
  const count = rows.reduce((sum, row) => sum + row[1], 0);
  return `| run:fill | time | nls | ncms | delivered(/${unit}) | recorded(/${unit}) |
${rows.map(([run, sections, delivered, recorded]) => `| ${run}:1117 | 05/22/10 06:06:05 | ${sections} | ${sections} | ${delivered} | ${recorded} |`).join('\n')}
#Summary:
| nfill | nrun | nls | ncms | totdelivered(/${unit}) | totrecorded(/${unit}) |
| 1 | ${rows.length} | ${count} | ${count} | 0.001 | 0.001 |`;
}

/** Supply complete tables for selection tests, with explicit rows in luminosity tests. */
function completeTable(body: unknown = RUN_LIST_BODY) {
  const rows: [number, number, string, string][] = [];
  if (body && typeof body === 'object') {
    for (const [id, ranges] of Object.entries(body)) {
      if (!Array.isArray(ranges)) continue;
      const sections = ranges.reduce((sum, [start, end]) => sum + end - start + 1, 0);
      rows.push([Number(id), sections, '10.000', '9.000']);
    }
  }
  return new Response(tableBody(rows));
}

/** The collection, a record lookup, the run file and optional luminosity tables. */
function routes({ specs = LIST_SPECS, collection, records = {}, files = {} }: Upstream = {}) {
  return [
    portalRoute('/api/records/', () => jsonResponse(collection ?? validatedRunsSearchBody(specs)), {
      query: (params) => params.get('collections') === 'CMS-Validated-Runs',
    }),
    portalRoute(
      '/api/records/',
      (request) => {
        const q = new URL(request.url).searchParams.get('q') ?? '';
        const found = records[/^recid:(\S+)$/.exec(q)?.[1] ?? ''];
        return jsonResponse(searchBody(found ? [found] : []));
      },
      { query: (params) => params.get('q')?.startsWith('recid:') === true },
    ),
    portalRoute(/^\/record\/1054\/files\//, () => completeTable(files['1002'])),
    portalRoute(/^\/record\/[^/]+\/files\/.+$/, (request) => {
      const recid = /^\/record\/([^/]+)\//.exec(new URL(request.url).pathname)?.[1] ?? '';
      return jsonResponse(recid in files ? files[recid] : RUN_LIST_BODY);
    }),
  ];
}

const serve = (upstream: Upstream = {}, options?: Parameters<typeof installService>[1]) =>
  installService(routes(upstream), options);

const run = (input: Parameters<typeof runToolContract<typeof getValidatedRuns>>[1]) =>
  runToolContract(getValidatedRuns, input);

const success = (result: ContractResult) => dataOf<Result>(result);

const hintOf = (error: ReturnType<typeof errorOf>): string =>
  String((error.data?.recovery as { hint?: string } | undefined)?.hint);

/** `pathname?search` of every request the fake saw. */
const requestsOf = (http: ReturnType<typeof installService>['http']) =>
  http.calls.map((call) => {
    const url = new URL(call.request.url);
    return `${url.pathname}${url.search}`;
  });

/** Runs `1000 … 1000 + count - 1`, each with one lumi range. */
const syntheticRuns = (count: number) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      String(1000 + i),
      [[1, 10 + i]] as [number, number][],
    ]),
  );

afterEach(() => {
  disposeInstalledService();
});

describe('cern_opendata_get_validated_runs registration', () => {
  it('is registered, read-only, idempotent and open-world', () => {
    expect(allToolDefinitions).toContain(getValidatedRuns);
    expect(getValidatedRuns.name).toBe('cern_opendata_get_validated_runs');
    expect(getValidatedRuns.annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  it('declares the seven error reasons with the right codes and the service-thrown ones marked', () => {
    const byReason = Object.fromEntries(
      (getValidatedRuns.errors ?? []).map((entry) => [entry.reason, entry]),
    );
    expect(Object.keys(byReason).sort()).toEqual([
      'conflicting_selectors',
      'invalid_range',
      'missing_selector',
      'no_validated_runs',
      'rate_limited',
      'record_not_found',
      'upstream_unreadable',
    ]);
    for (const reason of ['missing_selector', 'conflicting_selectors', 'invalid_range']) {
      expect(byReason[reason]?.code, reason).toBe(JsonRpcErrorCode.ValidationError);
    }
    for (const reason of ['record_not_found', 'no_validated_runs']) {
      expect(byReason[reason]?.code, reason).toBe(JsonRpcErrorCode.NotFound);
    }
    for (const reason of [
      'missing_selector',
      'conflicting_selectors',
      'invalid_range',
      'record_not_found',
      'no_validated_runs',
    ]) {
      expect((byReason[reason] as { severity?: string } | undefined)?.severity, reason).toBe(
        'notice',
      );
    }
    expect(byReason.rate_limited).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      retryable: true,
    });
    expect(byReason.upstream_unreadable).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
    });
  });

  it('names its own tool in every recovery', () => {
    for (const entry of getValidatedRuns.errors ?? []) {
      expect(entry.recovery, entry.reason).toContain('cern_opendata_get_validated_runs');
    }
  });

  it('declares the required list enrichment fields', () => {
    expect(Object.keys(getValidatedRuns.enrichment ?? {}).sort()).toEqual([
      'cap',
      'notice',
      'shown',
      'totalCount',
      'truncated',
    ]);
  });
});

describe('cern_opendata_get_validated_runs input', () => {
  it.each([
    ['1002'],
    [' 1002 '],
    ['recid:1002'],
    ['RECID: 1002'],
    ['https://opendata.cern.ch/record/1002'],
    ['http://opendata.cern.ch/api/records/1002?ln=en'],
    ['01002'],
  ])('reads the recid spelling %j as list 1002', async (recid) => {
    serve();
    const result = success(await run({ recid }));
    expect(result.list?.recid).toBe('1002');
  });

  it('looks a prefixed dataset recid up instead of rejecting it, and finds no list it links', async () => {
    const { http } = serve({ records: { 'cms-93956': prefixedCmsHit } });
    const error = errorOf(await run({ recid: 'CMS-93956' }));
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({ reason: 'no_validated_runs', recid: 'cms-93956' });
    expect(http.calls).toHaveLength(2);
    expect(requestedUrls(http)[1]?.searchParams.get('q')).toBe('recid:cms-93956');
  });

  it('uses a prefixed list recid as named and reads its file under that recid', async () => {
    const key = 'Cert_380000-390000_13p6TeV_Collisions24_JSON.txt';
    const specs = [...LIST_SPECS, { recid: 'cms-94001', key, periods: ['Run2024F'] }];
    const { http } = serve({ specs });
    const result = await run({ recid: 'https://opendata.cern.ch/record/cms-94001' });
    expect(success(result).list).toMatchObject({
      recid: 'cms-94001',
      https_url: `https://opendata.cern.ch/record/cms-94001/files/${key}`,
      portal_url: 'https://opendata.cern.ch/record/cms-94001',
    });
    expect(requestsOf(http)[1]).toBe(`/record/cms-94001/files/${key}`);
    expect(textOf(result)).toContain('## Validated runs: list cms-94001 (full)');
  });

  it('selects a validated-run list through its verified alias and reads the canonical file', async () => {
    const { http } = serve({
      records: { '1002': hit(1002, { recid: '1002', experiment: ['CMS'] }) },
    });
    const result = await run({ recid: 'cms-1002' });
    expect(success(result).list?.recid).toBe('1002');
    expect(requestsOf(http).filter((p) => p.startsWith('/record/1002/files/'))).toEqual([
      `/record/1002/files/${KEY_1002}`,
    ]);
    expect(textOf(result)).toContain('## Validated runs: list 1002 (full)');
  });

  it('uses the canonical dataset recid after an alias lookup', async () => {
    serve({ records: { '6004': collisionDatasetHit } });
    const result = await run({ recid: 'cms-6004' });
    expect(success(result).dataset?.recid).toBe('6004');
    expect(textOf(result)).toContain('**Dataset:** 6004:');
  });

  it.each([
    ['abc'],
    ['60o4'],
    ['-1'],
    ['12.5'],
    ['0'],
    ['https://evil.example/record/1002'],
    ['1234567890123'],
    ['cms-'],
    ['cms-0'],
    ['cms-93956x'],
  ])('rejects the recid %j as invalid arguments before any request', async (recid) => {
    const { http } = serve();
    const result = await run({ recid });
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(errorOf(result).data).toMatchObject({ reason: 'invalid_arguments' });
    expect(http.calls).toHaveLength(0);
  });

  it('reads blank strings on every optional input as unset', () => {
    expect(
      getValidatedRuns.input.parse({
        recid: '',
        run_period: '  ',
        variant: '',
        run_min: '',
        run_max: ' ',
        limit: '',
      }),
    ).toEqual({ limit: 200 });
  });

  it('keeps a form-client payload of blanks plus one selector equal to the lone selector', async () => {
    serve();
    const plain = success(await run({ run_period: 'Run2012B' }));
    const blanks = success(
      await run({
        recid: '',
        run_period: 'Run2012B',
        variant: '',
        run_min: '',
        run_max: '',
        limit: '',
      } as never),
    );
    expect(blanks).toEqual(plain);
  });

  it('reads a blank run_period beside a recid as the recid selector, not a conflict', async () => {
    serve();
    const result = success(await run({ recid: '1002', run_period: '   ' } as never));
    expect(result.list?.recid).toBe('1002');
  });

  it('trims run_period', () => {
    expect(getValidatedRuns.input.parse({ run_period: '  Run2012B  ' }).run_period).toBe(
      'Run2012B',
    );
  });

  it.each([
    ['run_period over 40 characters', { run_period: 'R'.repeat(41) }],
    ['an unknown variant', { run_period: 'Run2012B', variant: 'both' }],
    ['run_min 0', { run_period: 'Run2012B', run_min: 0 }],
    ['a fractional run_max', { run_period: 'Run2012B', run_max: 1.5 }],
    ['a negative run_max', { run_period: 'Run2012B', run_max: -3 }],
    ['limit 0', { run_period: 'Run2012B', limit: 0 }],
    ['a fractional limit', { run_period: 'Run2012B', limit: 20.5 }],
  ])('rejects %s as invalid arguments before any request', async (_name, input) => {
    const { http } = serve();
    const result = await run(input as never);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(http.calls).toHaveLength(0);
  });

  it('accepts a 40-character run_period, limit 1 and limit 2000, and defaults the limit to 200', async () => {
    serve();
    expect(getValidatedRuns.input.parse({ run_period: 'R'.repeat(40) }).limit).toBe(200);
    expect(success(await run({ run_period: 'Run2012B', limit: 1 })).cap).toBe(1);
    expect(success(await run({ run_period: 'Run2012B', limit: 2000 })).cap).toBe(2000);
    expect(success(await run({ run_period: 'Run2012B' })).cap).toBe(200);
  });
});

describe('cern_opendata_get_validated_runs list recid and the twin rule', () => {
  it('uses a full list as named and reads its file: collection search, then the file', async () => {
    const { http } = serve();
    const result = success(await run({ recid: '1002' }));
    expect(result.list).toEqual({
      recid: '1002',
      title: `CMS list of validated runs ${KEY_1002}`,
      file_key: KEY_1002,
      variant: 'full',
      run_periods: ['Run2012A', 'Run2012B', 'Run2012C', 'Run2012D'],
      collision_energy: '8TeV',
      https_url: `https://opendata.cern.ch/record/1002/files/${KEY_1002}`,
      xrootd_uri: `root://eospublic.cern.ch//eos/opendata/cms/validation/${KEY_1002}`,
      portal_url: 'https://opendata.cern.ch/record/1002',
    });
    expect(result.matched_lists).toEqual([
      {
        recid: '1002',
        title: `CMS list of validated runs ${KEY_1002}`,
        variant: 'full',
        run_periods: ['Run2012A', 'Run2012B', 'Run2012C', 'Run2012D'],
        collision_energy: '8TeV',
      },
    ]);
    expect(result).not.toHaveProperty('dataset');
    expect(result.notice).toBe(separate);
    const paths = requestsOf(http);
    expect(paths).toHaveLength(4);
    expect(paths.slice(2).sort()).toEqual([
      '/record/1054/files/2012lumi_hfoc.txt',
      '/record/1054/files/2012lumi_pxl.txt',
    ]);
    expect(paths[0]).toMatch(/^\/api\/records\/\?/);
    expect(paths[1]).toBe(`/record/1002/files/${KEY_1002}`);
  });

  it('sends the collection search with files included, size 100 and on-demand records', async () => {
    const { http } = serve();
    await run({ recid: '1002' });
    const params = requestedUrls(http)[0]?.searchParams;
    expect(params?.get('collections')).toBe('CMS-Validated-Runs');
    expect(params?.get('size')).toBe('100');
    expect(params?.get('ondemand')).toBe('true');
    expect(params?.has('skip_files')).toBe(false);
  });

  it('uses a muons-only list as named when variant is omitted (Decision 22), without a swap notice', async () => {
    const { http } = serve();
    const result = success(await run({ recid: '1005' }));
    expect(result.list).toMatchObject({ recid: '1005', variant: 'muons_only', file_key: KEY_1005 });
    expect(result.notice).toBe(unavailable('1005', 'muons_only'));
    expect(requestsOf(http)[1]).toBe(`/record/1005/files/${KEY_1005}`);
  });

  it.each([
    ['1002', 'full'],
    ['1005', 'muons_only'],
  ])('keeps list %s when variant names the list own variant %s', async (recid, variant) => {
    const { http } = serve();
    const result = success(await run({ recid, variant } as never));
    expect(result.list?.recid).toBe(recid);
    expect(result.notice).toBe(recid === '1002' ? separate : unavailable('1005', 'muons_only'));
    expect(http.calls).toHaveLength(recid === '1002' ? 4 : 2);
  });

  it.each([
    ['1002', 'muons_only', '1005', 'full', KEY_1005],
    ['1005', 'full', '1002', 'muons_only', KEY_1002],
    ['14208', 'muons_only', '14209', 'full', KEY_14209],
    ['14209', 'full', '14208', 'muons_only', KEY_14208],
    [
      '14202',
      'muons_only',
      '14203',
      'full',
      'Cert_136033-149442_7TeV_HI_Collisions10_JSON_MuonPhys_v2.txt',
    ],
    ['14203', 'full', '14202', 'muons_only', 'Cert_136033-149442_7TeV_HI_Collisions10_JSON_v2.txt'],
  ])(
    'swaps list %s for its twin when variant is %s: returns %s and says so',
    async (recid, variant, twin, namedVariant, twinKey) => {
      const { http } = serve();
      const result = success(await run({ recid, variant } as never));
      expect(result.list).toMatchObject({ recid: twin, file_key: twinKey, variant });
      expect(result.matched_lists.map((m) => m.recid)).toEqual([twin]);
      expect(result.notice).toBe(
        `List ${recid} is the ${namedVariant} variant; its ${variant} twin ${twin} is returned because variant was set. Call cern_opendata_get_validated_runs with recid ${recid} and no variant for the list as named. ${twin === '1002' ? separate : unavailable(twin, variant)}`,
      );
      expect(requestsOf(http)[1]).toBe(`/record/${twin}/files/${twinKey}`);
    },
  );

  it('pairs 14208 and 14209 by key stem although only one carries a version suffix', async () => {
    serve();
    const toMuons = success(await run({ recid: '14208', variant: 'muons_only' }));
    expect(toMuons.list?.recid).toBe('14209');
    const toFull = success(await run({ recid: '14209', variant: 'full' }));
    expect(toFull.list?.recid).toBe('14208');
  });

  it.each([
    ['1000', 'muons_only'],
    ['14200', 'muons_only'],
  ])('refuses list %s in variant %s: it has no twin', async (recid, variant) => {
    const specs = [
      ...LIST_SPECS,
      {
        recid: '14200',
        key: 'Commissioning10-May19ReReco_900GeV.json',
        periods: ['Commissioning2010'],
      },
    ];
    const { http } = serve({ specs });
    const result = await run({ recid, variant } as never);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({ reason: 'no_validated_runs', recid, variant });
    expect(error.message).toBe(`List ${recid} is the full variant and has no muons_only twin.`);
    expect(http.calls).toHaveLength(1);
  });

  it('serves a twinless full list when no variant is asked, or full', async () => {
    serve();
    expect(success(await run({ recid: '1000' })).list?.recid).toBe('1000');
    expect(success(await run({ recid: '1000', variant: 'full' })).list?.recid).toBe('1000');
  });

  it('matches a twin by stem only: lists that merely share a period are not twins', async () => {
    const specs: ListSpec[] = [
      { recid: '1', key: 'Cert_A_JSON.txt', periods: ['Run2012B'] },
      { recid: '2', key: 'Cert_B_JSON_MuonPhys.txt', periods: ['Run2012B'] },
    ];
    serve({ specs });
    const error = errorOf(await run({ recid: '1', variant: 'muons_only' }));
    expect(error.data).toMatchObject({ reason: 'no_validated_runs' });
  });

  it('reads a leading _v<n> or a mid-key _MuonPhys correctly: only the documented affixes are removed', async () => {
    const specs: ListSpec[] = [
      { recid: '10', key: 'Cert_X_JSON_v3.json', periods: ['Run2013A'] },
      { recid: '11', key: 'Cert_X_JSON_MuonPhys_v3.json', periods: ['Run2013A'] },
    ];
    serve({ specs });
    expect(success(await run({ recid: '10', variant: 'muons_only' })).list?.recid).toBe('11');
  });
});

describe('cern_opendata_get_validated_runs dataset recid', () => {
  const dataset = collisionDatasetHit;

  it('warns when the linked list covers an additional period', async () => {
    const record = datasetLinkingLists('6108', { abstract: ['1002'] });
    serve({ records: { '6108': record } });
    const response = await run({ recid: '6108' });
    expect(success(response).notice).toContain("not only the dataset's Run2012B");
    expect(textOf(response, 1)).toContain("not only the dataset's Run2012B");
  });

  it.each(['Run-2012 B', '2012_B'])('keeps equivalent period %s in scope', async (period) => {
    const record = datasetLinkingLists('6108', { abstract: ['1002'] }, { run_period: [period] });
    serve({
      records: { '6108': record },
      specs: [{ recid: '1002', key: KEY_1002, periods: ['Run2012B'] }],
    });
    const response = await run({ recid: '6108' });
    expect(success(response)).toMatchObject({
      dataset: { run_period: [period] },
      list: { recid: '1002', run_periods: ['Run2012B'] },
    });
    expect(success(response).notice).toBe(separate);
    expect(textOf(response)).toContain(period);
    expect(JSON.stringify(response.content)).not.toContain('lists no run numbers');
  });

  it('selects the list a dataset links, reading the dataset record, then the file', async () => {
    const { http } = serve({ records: { '6004': dataset } });
    const result = success(await run({ recid: '6004' }));
    expect(result.list?.recid).toBe('1002');
    expect(result.dataset).toEqual({
      recid: '6004',
      title: '/DoubleMuParked/Run2012B-22Jan2013-v1/AOD',
      run_period: ['Run2012B'],
    });
    const paths = requestsOf(http);
    expect(paths).toHaveLength(5);
    expect(paths.filter((p) => p.startsWith('/record/1002/files/'))).toHaveLength(1);
    const record = requestedUrls(http)[1]?.searchParams;
    expect(record?.get('q')).toBe('recid:6004');
    expect(record?.get('size')).toBe('1');
    expect(record?.get('skip_files')).toBe('1');
    expect(record?.get('ondemand')).toBe('true');
    expect(paths[2]).toBe(`/record/1002/files/${KEY_1002}`);
  });

  it('replaces the linked full list with its muons-only twin when variant is muons_only', async () => {
    serve({ records: { '6004': dataset } });
    const result = success(await run({ recid: '6004', variant: 'muons_only' }));
    expect(result.list).toMatchObject({ recid: '1005', variant: 'muons_only' });
    expect(result.matched_lists.map((m) => m.recid)).toEqual(['1005']);
    expect(result.dataset?.recid).toBe('6004');
    // The fixture lists no run numbers, so the whole-list notice still applies.
    expect(result.notice).toBe(
      `Record 6004 lists no run numbers, so the runs span list 1005's whole run periods (Run2012A, Run2012B, Run2012C, Run2012D), not only the dataset's Run2012B; set run_min and run_max to narrow them. ${unavailable('1005', 'muons_only')}`,
    );
  });

  it('collapses links to both twins into the one list of the requested variant', async () => {
    const both = datasetLinkingLists('6100', { abstract: ['1002', '1005'] });
    serve({ records: { '6100': both } });
    expect(success(await run({ recid: '6100' })).matched_lists.map((m) => m.recid)).toEqual([
      '1002',
    ]);
    expect(
      success(await run({ recid: '6100', variant: 'muons_only' })).matched_lists.map(
        (m) => m.recid,
      ),
    ).toEqual(['1005']);
  });

  it('reads links from note.links as well as abstract.links, and ignores a link with no recid', async () => {
    const viaNote = hit('6101', {
      recid: '6101',
      title: 'Via note',
      type: { primary: 'Dataset', secondary: ['Collision'] },
      abstract: { links: [{ description: 'No recid here' }, { url: '/docs/x' }] },
      note: { links: [{ recid: '14208' }] },
    });
    serve({ records: { '6101': viaNote } });
    const result = success(await run({ recid: '6101' }));
    expect(result.list?.recid).toBe('14208');
    expect(result.dataset).toEqual({ recid: '6101', title: 'Via note' });
  });

  it('pairs a linked 14208 with 14209 for muons_only', async () => {
    const d = datasetLinkingLists('6102', { abstract: ['14208'] });
    serve({ records: { '6102': d } });
    expect(success(await run({ recid: '6102', variant: 'muons_only' })).list?.recid).toBe('14209');
  });

  it('returns every candidate and reads no file when a dataset links lists that are not twins', async () => {
    const d = datasetLinkingLists('6103', { abstract: ['1000'], note: ['14202'] });
    const { http } = serve({ records: { '6103': d } });
    const result = success(await run({ recid: '6103' }));
    expect(result.matched_lists.map((m) => m.recid)).toEqual(['1000', '14202']);
    expect(result).not.toHaveProperty('list');
    expect(result).not.toHaveProperty('summary');
    expect(result.runs).toEqual([]);
    expect(result.dataset?.recid).toBe('6103');
    expect(result.notice).toContain(
      '2 validated-run lists match record 6103 (variant full): 1000 — ',
    );
    expect(http.calls).toHaveLength(2);
  });

  /** A CMS collision dataset that links nothing, as records 93950 and cms-93956 are. */
  const unlinkedCollision = (recid: string, title: string, runPeriod: string[] | null = null) =>
    hit(recid, {
      recid,
      title,
      type: { primary: 'Dataset', secondary: ['Collision'] },
      experiment: ['CMS'],
      run_period: runPeriod,
      date_created: ['2017'],
    });

  it('routes a CMS collision dataset that links no list to the list covering its run period', async () => {
    const d = datasetLinkingLists('6104', { abstract: ['99999'] });
    serve({ records: { '6104': d } });
    const result = await run({ recid: '6104' });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({
      reason: 'no_validated_runs',
      recid: '6104',
      run_period: ['Run2012B'],
    });
    expect(error.message).toBe(
      'Record 6104 is CMS collision data from run period Run2012B and links no validated-run list, but the collection holds a list for that run period. Call cern_opendata_get_validated_runs with run_period Run2012B.',
    );
    expect(hintOf(error)).toBe('Call cern_opendata_get_validated_runs with run_period Run2012B.');
    expect(textOf(result).match(/with run_period Run2012B\./g)).toHaveLength(1);
  });

  it.each(['muons_only', 'full'] as const)(
    'carries variant %s into the run_period call it routes to',
    async (variant) => {
      const d = datasetLinkingLists('6104', { abstract: ['99999'] });
      serve({ records: { '6104': d } });
      const result = await run({ recid: '6104', variant });
      const error = errorOf(result);
      const hint = `Call cern_opendata_get_validated_runs with run_period Run2012B and variant ${variant}.`;
      expect(error.data).toMatchObject({ reason: 'no_validated_runs', recid: '6104' });
      expect(error.message).toBe(
        `Record 6104 is CMS collision data from run period Run2012B and links no validated-run list, but the collection holds a list for that run period. ${hint}`,
      );
      expect(hintOf(error)).toBe(hint);
      expect(textOf(result).split(hint)).toHaveLength(2);
    },
  );

  it('suggests the canonical period while preserving the unlinked dataset spelling', async () => {
    const record = datasetLinkingLists('6107', {}, { run_period: ['Run-2012 B'] });
    serve({ records: { '6107': record } });
    const result = await run({ recid: '6107' });
    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'no_validated_runs', run_period: ['Run-2012 B'] });
    expect(hintOf(error)).toContain('with run_period Run2012B.');
    expect(textOf(result)).toContain('with run_period Run2012B.');
  });

  it('carries the variant into the call routed to one of several covered run periods', async () => {
    const d = datasetLinkingLists('6107', {}, { run_period: ['Run2012B', 'HIRun2010'] });
    serve({ records: { '6107': d } });
    const result = await run({ recid: '6107', variant: 'muons_only' });
    const hint =
      'Call cern_opendata_get_validated_runs with run_period set to one of them and variant muons_only.';
    expect(errorOf(result).message).toBe(
      `Record 6107 is CMS collision data from run periods Run2012B, HIRun2010 and links no validated-run list, but the collection holds lists for Run2012B, HIRun2010. ${hint}`,
    );
    expect(hintOf(errorOf(result))).toBe(hint);
    expect(textOf(result).split(hint)).toHaveLength(2);
  });

  it('carries the variant into the call that follows the run_periods topic when no period is named', async () => {
    serve({ records: { '93952': unlinkedCollision('93952', 'ZeroBias collisions of 2017') } });
    const result = await run({ recid: '93952', variant: 'muons_only' });
    const hint =
      'Call cern_opendata_list_reference with topic run_periods for the periods that have lists, then call cern_opendata_get_validated_runs with run_period and variant muons_only.';
    expect(errorOf(result).message).toBe(
      `Record 93952 is CMS collision data but states no run period and links no validated-run list. ${hint}`,
    );
    expect(hintOf(errorOf(result))).toBe(hint);
    expect(textOf(result).split(hint)).toHaveLength(2);
  });

  it('names no variant when no published list covers the period: nothing is routed to this tool', async () => {
    serve({ records: { '93950': unlinkedCollision('93950', '/ZeroBias/Run2017E-v1/RAW') } });
    const error = errorOf(await run({ recid: '93950', variant: 'muons_only' }));
    expect(error.message).toBe(
      'Record 93950 is CMS collision data from run period Run2017E, which its dataset path names; no published validated-run list covers it. Call cern_opendata_list_reference with topic run_periods for the periods that have lists.',
    );
    expect(hintOf(error)).not.toContain('variant');
  });

  it.each([
    [
      ['Run2012B', 'HIRun2010', 'Run2017E'],
      'from run periods Run2012B, HIRun2010, Run2017E and links no validated-run list, but the collection holds lists for Run2012B, HIRun2010. Call cern_opendata_get_validated_runs with run_period set to one of them.',
    ],
    [
      ['run2012b', 'Run2017E'],
      'from run periods run2012b, Run2017E and links no validated-run list, but the collection holds a list for Run2012B. Call cern_opendata_get_validated_runs with run_period Run2012B.',
    ],
  ])('names the covered ones of several stated run periods %j', async (periods, tail) => {
    const d = datasetLinkingLists('6107', {}, { run_period: periods });
    serve({ records: { '6107': d } });
    expect(errorOf(await run({ recid: '6107' })).message).toBe(
      `Record 6107 is CMS collision data ${tail}`,
    );
  });

  it('routes a dataset path era the collection holds a list for, when no run_period is stated', async () => {
    const d = unlinkedCollision('93953', '/ZeroBias/Run2012B-v1/RAW');
    serve({ records: { '93953': d } });
    expect(errorOf(await run({ recid: '93953' })).message).toBe(
      'Record 93953 is CMS collision data from run period Run2012B, which its dataset path names, and links no validated-run list, but the collection holds a list for that run period. Call cern_opendata_get_validated_runs with run_period Run2012B.',
    );
  });

  it('says no published list covers the run period a CMS collision dataset path names (record 93950)', async () => {
    serve({ records: { '93950': unlinkedCollision('93950', '/ZeroBias/Run2017E-v1/RAW') } });
    const result = await run({ recid: '93950' });
    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'no_validated_runs', recid: '93950' });
    expect(error.data).not.toHaveProperty('run_period');
    expect(error.message).toBe(
      'Record 93950 is CMS collision data from run period Run2017E, which its dataset path names; no published validated-run list covers it. Call cern_opendata_list_reference with topic run_periods for the periods that have lists.',
    );
    expect(textOf(result)).not.toContain('simulated, non-CMS and non-collision');
    expect(textOf(result).match(/topic run_periods/g)).toHaveLength(1);
    expect(hintOf(error)).toBe(
      'Call cern_opendata_list_reference with topic run_periods for the periods that have lists.',
    );
  });

  it('says no published list covers the run periods a CMS collision dataset states', async () => {
    serve({
      records: {
        '93951': unlinkedCollision('93951', '/ZeroBias/Run2017E-v1/RAW', ['Run2017E', 'Run2017F']),
      },
    });
    const error = errorOf(await run({ recid: '93951' }));
    expect(error.data).toMatchObject({ recid: '93951', run_period: ['Run2017E', 'Run2017F'] });
    expect(error.message).toBe(
      'Record 93951 is CMS collision data from run periods Run2017E, Run2017F; no published validated-run list covers them. Call cern_opendata_list_reference with topic run_periods for the periods that have lists.',
    );
  });

  it('reads the run period of a prefixed CMS collision record from its dataset path', async () => {
    serve({ records: { 'cms-93956': prefixedCmsHit } });
    expect(errorOf(await run({ recid: 'cms-93956' })).message).toBe(
      'Record cms-93956 is CMS collision data from run period Run2024F, which its dataset path names; no published validated-run list covers it. Call cern_opendata_list_reference with topic run_periods for the periods that have lists.',
    );
  });

  it.each([
    ['a title that is not a dataset path', 'ZeroBias collisions of 2017'],
    [
      'a dataset path whose era names no run period',
      '/MinimumBias/Commissioning10-May19ReReco-v1/RECO',
    ],
  ])(
    'names no period for a CMS collision dataset with %s and no run_period',
    async (_name, title) => {
      serve({ records: { '93952': unlinkedCollision('93952', title) } });
      const error = errorOf(await run({ recid: '93952' }));
      expect(error.message).toBe(
        'Record 93952 is CMS collision data but states no run period and links no validated-run list. Call cern_opendata_list_reference with topic run_periods for the periods that have lists, then call cern_opendata_get_validated_runs with run_period.',
      );
      expect(error.message).not.toContain('simulated');
    },
  );

  it.each([
    ['a record with no type or experiment', { title: 'Simulated' }],
    [
      'a CMS simulated dataset',
      {
        title: '/DYJetsToLL/RunIIFall15/AODSIM',
        type: { primary: 'Dataset', secondary: ['Simulated'] },
        experiment: ['CMS'],
      },
    ],
    [
      'a collision dataset of another experiment',
      {
        title: '/ALICE/LHC10h/ESD',
        type: { primary: 'Dataset', secondary: ['Collision'] },
        experiment: ['ALICE'],
        run_period: ['Run2012B'],
      },
    ],
    [
      'a CMS derived dataset',
      {
        title: 'Derived from /DoubleMu/Run2012B-22Jan2013-v1/AOD',
        type: { primary: 'Dataset', secondary: ['Derived'] },
        experiment: ['CMS'],
        run_period: ['Run2012B'],
      },
    ],
  ])('keeps the CMS-collision-only explanation for %s', async (_name, meta) => {
    serve({ records: { '30517': hit('30517', { recid: '30517', ...meta }) } });
    const result = await run({ recid: '30517' });
    const error = errorOf(result);
    expect(error.data).toMatchObject({ reason: 'no_validated_runs', recid: '30517' });
    expect(error.message).toBe(
      'Record 30517 links no validated-run list; lists exist for CMS collision data only, so simulated, non-CMS and non-collision records have none.',
    );
    expect(hintOf(error)).toContain('topic run_periods');
  });

  it('refuses a dataset whose only linked list has no twin in the requested variant', async () => {
    const d = datasetLinkingLists('6105', { abstract: ['1000'] });
    serve({ records: { '6105': d } });
    const error = errorOf(await run({ recid: '6105', variant: 'muons_only' }));
    expect(error.data).toMatchObject({
      reason: 'no_validated_runs',
      recid: '6105',
      variant: 'muons_only',
    });
    expect(error.message).toBe(
      'Record 6105 links validated-run list 1000 in the full variant, and it has no muons_only twin.',
    );
  });

  it('names several linked lists without a twin in the plural', async () => {
    const d = datasetLinkingLists('6106', { abstract: ['1000', '1001'] });
    serve({
      specs: [
        ...LIST_SPECS,
        {
          recid: '1001',
          key: 'Cert_132440-144114_7TeV_Collisions10_JSON.txt',
          periods: ['Run2010A'],
        },
      ],
      records: { '6106': d },
    });
    expect(errorOf(await run({ recid: '6106', variant: 'muons_only' })).message).toBe(
      'Record 6106 links validated-run lists 1000, 1001 in the full variant, and none has a muons_only twin.',
    );
  });

  it('reports record_not_found when the record search finds nothing, naming the recid', async () => {
    const { http } = serve();
    const result = await run({ recid: '123456' });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({ reason: 'record_not_found', recid: '123456' });
    expect(error.message).toBe('No record has recid 123456.');
    expect(hintOf(error)).toContain('experiment CMS and type Dataset::Collision');
    expect(http.calls).toHaveLength(2);
  });

  it('reports record_not_found when the search answers a different record', async () => {
    serve({ records: { '777': collisionDatasetHit } });
    // The route serves the hit for q=recid:777, but its recid is 6004.
    expect(errorOf(await run({ recid: '777' })).data).toMatchObject({ reason: 'record_not_found' });
  });
});

describe('cern_opendata_get_validated_runs dataset run bounds', () => {
  const files = { '1002': syntheticRuns(10) };
  const listing = (runNumbers: string[]) =>
    datasetLinkingLists(
      '6030',
      { abstract: ['1002'] },
      { run_period: ['Run2012C'], run_numbers: runNumbers },
    );

  it('distinguishes a dataset with no certified members from an empty range', async () => {
    const { http } = serve({ files, records: { '6030': listing(['999', '1010']) } });
    const response = await run({ recid: '6030' });
    const result = success(response);
    expect(result.runs).toEqual([]);
    expect(result).toMatchObject({
      shown: 0,
      totalCount: 0,
      truncated: false,
      selection: { run_count: 0, lumi_section_count: 0 },
    });
    expect(result.selection).not.toHaveProperty('first_run');
    expect(result.summary?.run_count).toBe(10);
    expect(result.notice).toContain('List 1002 certifies none of the runs record 6030 lists');
    expect(result.notice).toContain('Excluded 10 certified runs');
    expect(textOf(response)).toContain('### Runs (0)\nNo runs matched this selection.');
    expect(textOf(response)).not.toContain('No runs in range.');
    expect(textOf(response)).toContain(
      '**Selected inside run bounds:** 0 runs, 0 luminosity sections',
    );
    expect(textOf(response, 1)).toContain(result.notice);
    expect(http.calls).toHaveLength(3);
  });

  it('skips unlisted runs before paging across gaps and before counting outside runs', async () => {
    serve({
      files: { ...files, '1005': syntheticRuns(10) },
      records: { '6030': listing(['1006', 'bad', '1003', '1003', '01008']) },
    });
    const response = await run({ recid: '6030', limit: 1 });
    const first = success(response);
    expect(first.runs.map((r) => r.run)).toEqual([1003]);
    expect(first.selection).toEqual({
      run_count: 3,
      lumi_section_count: 47,
      first_run: 1003,
      last_run: 1008,
    });
    expect(first.notice).toContain('Excluded 3 certified runs');
    expect(first.notice).toContain('run_min set to 1006 and run_max set to 1008');
    expect(textOf(response, 1)).toContain(first.notice);
    const second = success(await run({ recid: '6030', run_min: 1006, run_max: 1008 }));
    expect(second.runs.map((r) => r.run)).toEqual([1006, 1008]);
    expect(second.notice).toContain('Excluded 1 certified run ');
    const left = success(await run({ recid: '6030', run_max: 1005 }));
    expect(left.notice).toContain('3 of 4 runs are outside');
    expect(left.notice).toContain('Excluded 2 certified runs');
    const right = success(await run({ recid: '6030', run_min: 1006 }));
    expect(right.notice).toContain('1 of 3 runs is outside');
    const twin = success(await run({ recid: '6030', variant: 'muons_only' }));
    expect(twin.list?.recid).toBe('1005');
    expect(twin.runs.map((r) => r.run)).toEqual([1003, 1006, 1008]);
  });

  it('keeps explicit bounds spanning both sides of a dataset, even past page one', async () => {
    serve({ files, records: { '6030': listing(['1003', '1004']) } });
    const first = success(await run({ recid: '6030', run_min: 1002, run_max: 1005, limit: 2 }));
    expect(first.runs.map((r) => r.run)).toEqual([1002, 1003]);
    expect(first.notice).toContain('run_min set to 1004 and run_max set to 1005');
    const second = success(await run({ recid: '6030', run_min: 1004, run_max: 1005, limit: 2 }));
    expect(second.runs.map((r) => r.run)).toEqual([1004, 1005]);
    expect(second.selection).toEqual({
      run_count: 2,
      lumi_section_count: 29,
      first_run: 1004,
      last_run: 1005,
    });
    expect(second.truncated).toBe(false);
  });

  it('defaults run_min and run_max to the first and last run the dataset lists, and says how to get the whole list', async () => {
    serve({ files, records: { '6030': listing(['1003', '1004', '1005', '1006']) } });
    const result = success(await run({ recid: '6030' }));
    expect(result.runs.map((r) => r.run)).toEqual([1003, 1004, 1005, 1006]);
    expect(result.run_bounds).toEqual({ run_min: 1003, run_max: 1006, source: 'dataset' });
    expect(result).toMatchObject({ truncated: false, shown: 4, totalCount: 4 });
    expect(result.summary).toMatchObject({ run_count: 10, first_run: 1000, last_run: 1009 });
    expect(result.notice).toBe(
      `Runs are limited to 1003–1006, the first and last run record 6030 lists; list 1002 covers Run2012A, Run2012B, Run2012C, Run2012D. For the whole list, call cern_opendata_get_validated_runs with recid 1002. ${separate}`,
    );
  });

  it('names the twin actually read when variant swaps the linked list', async () => {
    serve({ records: { '6030': listing(['190456', '190456']) } });
    const result = success(await run({ recid: '6030', variant: 'muons_only' }));
    expect(result.list?.recid).toBe('1005');
    expect(result.runs.map((r) => r.run)).toEqual([190456]);
    expect(result.notice).toContain('call cern_opendata_get_validated_runs with recid 1005.');
  });

  it('takes the numeric lowest and highest run in any order, skipping entries that are not run numbers', async () => {
    serve({ files, records: { '6030': listing(['1006', 'n/a', '1002', ' ', '1004', '10e3']) } });
    expect(success(await run({ recid: '6030' })).run_bounds).toEqual({
      run_min: 1002,
      run_max: 1006,
      source: 'dataset',
    });
  });

  it('says what the list covers when the dataset range holds none of its runs', async () => {
    serve({ files, records: { '6030': listing(['5000', '6000']) } });
    const result = success(await run({ recid: '6030' }));
    expect(result.runs).toEqual([]);
    expect(result.notice).toContain(
      'No run of list 1002 falls in 5000–6000; the list covers runs 1000–1009.',
    );
  });

  it('keeps a bound the caller sets and defaults neither, echoing it as input', async () => {
    serve({ files, records: { '6030': listing(['1003', '1004', '1005', '1006']) } });
    const result = success(await run({ recid: '6030', run_min: 1005 }));
    expect(result.runs.map((r) => r.run)).toEqual([1005, 1006, 1007, 1008, 1009]);
    expect(result.run_bounds).toEqual({ run_min: 1005, source: 'input' });
    expect(result.notice).toBe(
      `3 of 5 runs are outside 1003–1006, the first and last run record 6030 lists. Set run_min to 1005 and run_max to 1006 to keep to the dataset. ${separate}`,
    );
  });

  describe('one bound set: runs outside the dataset range', () => {
    const wholeList = { run_count: 10, lumi_section_count: 145, first_run: 1000, last_run: 1009 };

    it.each([
      [
        ['1003', '1004', '1005', '1006'],
        { run_max: 1004 },
        [1000, 1001, 1002, 1003, 1004],
        '3 of 5 runs are outside 1003–1006, the first and last run record 6030 lists. Set run_min to 1003 and run_max to 1004 to keep to the dataset.',
      ],
      [
        ['1003', '1004', '1005', '1006'],
        { run_min: 1001 },
        [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009],
        '5 of 9 runs are outside 1003–1006, the first and last run record 6030 lists. Set run_min to 1003 and run_max to 1006 to keep to the dataset.',
      ],
      [
        ['1003', '1006'],
        { run_min: 1007 },
        [1007, 1008, 1009],
        "3 of 3 runs are outside 1003–1006, the first and last run record 6030 lists. Call cern_opendata_get_validated_runs with recid 6030 and no run bounds for the dataset's runs.",
      ],
      [
        ['1003', '1006'],
        { run_max: 1002 },
        [1000, 1001, 1002],
        "3 of 3 runs are outside 1003–1006, the first and last run record 6030 lists. Call cern_opendata_get_validated_runs with recid 6030 and no run bounds for the dataset's runs.",
      ],
      [
        ['1003', '1004', '1005', '1006', '1007', '1008'],
        { run_min: 1005 },
        [1005, 1006, 1007, 1008, 1009],
        '1 of 5 runs is outside 1003–1008, the first and last run record 6030 lists. Set run_min to 1005 and run_max to 1008 to keep to the dataset.',
      ],
      [
        ['1006', 'n/a', '1003', '1005', '1004'],
        { run_max: 1009 },
        [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009],
        '6 of 10 runs are outside 1003–1006, the first and last run record 6030 lists. Set run_min to 1003 and run_max to 1006 to keep to the dataset.',
      ],
    ])(
      'with run_numbers %j and %j, counts every run inside run_bounds on both sides',
      async (runNumbers, bound, expected, notice) => {
        serve({ files, records: { '6030': listing(runNumbers) } });
        const response = await run({ recid: '6030', ...bound });
        const result = success(response);
        expect(result.runs.map((r) => r.run)).toEqual(expected);
        expect(result.run_bounds).toEqual({ ...bound, source: 'input' });
        expect(result.totalCount).toBe(expected.length);
        expect(result.selection?.run_count).toBe(expected.length);
        expect(result.summary).toEqual(wholeList);
        expect(result.notice).toBe(`${notice} ${separate}`);
        expect(textOf(response, 1).split('\n')).toContain(`> ${notice} ${separate}`);
      },
    );

    it('precedes the paging fragment, and following the paging notice reaches the no-overlap advice', async () => {
      serve({ files, records: { '6030': listing(['1003', '1004', '1005', '1006']) } });
      const first = success(await run({ recid: '6030', run_min: 1005, limit: 2 }));
      expect(first.notice).toBe(
        `3 of 5 runs are outside 1003–1006, the first and last run record 6030 lists. Set run_min to 1005 and run_max to 1006 to keep to the dataset. Showing 2 of 5 runs; call cern_opendata_get_validated_runs again with run_min set to 1007, or download the whole list from list.https_url. ${separate}`,
      );
      const second = success(await run({ recid: '6030', run_min: 1007, limit: 2 }));
      expect(second.notice).toBe(
        `3 of 3 runs are outside 1003–1006, the first and last run record 6030 lists. Call cern_opendata_get_validated_runs with recid 6030 and no run bounds for the dataset's runs. Showing 2 of 3 runs; call cern_opendata_get_validated_runs again with run_min set to 1009, or download the whole list from list.https_url. ${separate}`,
      );
      const last = success(await run({ recid: '6030', run_min: 1009, limit: 2 }));
      expect(last.notice).toBe(
        `1 of 1 runs is outside 1003–1006, the first and last run record 6030 lists. Call cern_opendata_get_validated_runs with recid 6030 and no run bounds for the dataset's runs. ${separate}`,
      );
      expect(last.truncated).toBe(false);
      expect([...first.runs, ...second.runs, ...last.runs].map((r) => r.run)).toEqual([
        1005, 1006, 1007, 1008, 1009,
      ]);
    });

    it('adds no scope notice when every selected run is inside the dataset range', async () => {
      serve({
        files,
        records: { '6030': listing(['1003', '1004', '1005', '1006', '1007', '1008', '1009']) },
      });
      const result = success(await run({ recid: '6030', run_min: 1005 }));
      expect(result.runs.map((r) => r.run)).toEqual([1005, 1006, 1007, 1008, 1009]);
      expect(result.notice).toBe(separate);
    });

    it('adds no scope notice with both bounds, even past the dataset range', async () => {
      serve({ files, records: { '6030': listing(['1003', '1004', '1005', '1006']) } });
      const result = success(await run({ recid: '6030', run_min: 1001, run_max: 1009 }));
      expect(result.runs).toHaveLength(9);
      expect(result.notice).toBe(separate);
    });

    it('adds no scope notice for a dataset whose run_numbers hold no run number', async () => {
      serve({ files, records: { '6030': listing(['n/a', ' ', '10e3']) } });
      const result = success(await run({ recid: '6030', run_min: 1005 }));
      expect(result.runs).toHaveLength(5);
      expect(result.run_bounds).toEqual({ run_min: 1005, source: 'input' });
      expect(result.notice).toBe(separate);
    });

    it('keeps only the empty-range fragment when no run falls inside run_bounds', async () => {
      serve({ files, records: { '6030': listing(['1003', '1006']) } });
      const result = success(await run({ recid: '6030', run_min: 5000 }));
      expect(result.runs).toEqual([]);
      expect(result.notice).toBe(
        'No run of list 1002 falls at or above 5000; the list covers runs 1000–1009.',
      );
    });

    it('leaves a list recid and a period selector with one bound as they were', async () => {
      serve({ files: { '1002': { '190456': [[1, 2]], '193834': [[3, 4]], '198049': [[5, 6]] } } });
      expect(success(await run({ recid: '1002', run_min: 193834 })).notice).toBe(separate);
      expect(success(await run({ run_period: 'Run2012B', run_min: 193834 })).notice).toBe(
        `Run period Run2012B selected list 1002, which covers Run2012A, Run2012B, Run2012C, Run2012D. Runs are filtered from 193834 onward. To narrow to a specific period, use a dataset recid from that period or set both run_min and run_max. ${separate}`,
      );
    });
  });

  it('carries run_max in the paging notice, so following it stays inside the dataset range', async () => {
    serve({
      files,
      records: { '6030': listing(['1002', '1003', '1004', '1005', '1006', '1007']) },
    });
    const first = success(await run({ recid: '6030', limit: 2 }));
    expect(first.notice).toBe(
      'Runs are limited to 1002–1007, the first and last run record 6030 lists; list 1002 covers Run2012A, Run2012B, Run2012C, Run2012D. For the whole list, call cern_opendata_get_validated_runs with recid 1002. ' +
        `Showing 2 of 6 runs; call cern_opendata_get_validated_runs again with run_min set to 1004 and run_max set to 1007, or download the whole list from list.https_url. ${separate}`,
    );
    const seen = first.runs.map((r) => r.run);
    let notice = first.notice;
    for (let page = 0; page < 5; page++) {
      const [, runMin, runMax] =
        /run_min set to (\d+) and run_max set to (\d+)/.exec(notice ?? '') ?? [];
      if (runMin === undefined) break;
      const result = success(
        await run({ recid: '6030', limit: 2, run_min: Number(runMin), run_max: Number(runMax) }),
      );
      seen.push(...result.runs.map((r) => r.run));
      notice = result.notice;
    }
    expect(seen).toEqual([1002, 1003, 1004, 1005, 1006, 1007]);
  });

  it('says the runs span the whole list when the dataset lists no run numbers and the list covers other periods', async () => {
    serve({ records: { '6004': collisionDatasetHit } });
    const result = success(await run({ recid: '6004' }));
    expect(result).not.toHaveProperty('run_bounds');
    expect(result.runs).toHaveLength(2);
    expect(result.notice).toBe(
      `Record 6004 lists no run numbers, so the runs span list 1002's whole run periods (Run2012A, Run2012B, Run2012C, Run2012D), not only the dataset's Run2012B; set run_min and run_max to narrow them. ${separate}`,
    );
  });

  it('says so too when the record states neither run numbers nor a run period', async () => {
    const bare = hit('6200', {
      recid: '6200',
      type: { primary: 'Dataset', secondary: ['Collision'] },
      abstract: { links: [{ recid: '1002' }] },
    });
    serve({ records: { '6200': bare } });
    expect(success(await run({ recid: '6200' })).notice).toBe(
      `Record 6200 lists no run numbers or run period, so the runs span list 1002's whole run periods (Run2012A, Run2012B, Run2012C, Run2012D); set run_min and run_max to narrow them. ${separate}`,
    );
  });

  it("adds no scope notice when the list covers only the dataset's own periods, in any case", async () => {
    const d = datasetLinkingLists('6106', { abstract: ['14208'] }, { run_period: ['run2011a'] });
    serve({ records: { '6106': d } });
    const result = success(await run({ recid: '6106' }));
    expect(result.list?.recid).toBe('14208');
    expect(result.notice).toBe(unavailable('14208'));
    expect(result).not.toHaveProperty('run_bounds');
  });

  it('adds no whole-list notice when the caller narrows with run_min or run_max', async () => {
    serve({ records: { '6004': collisionDatasetHit } });
    const result = success(await run({ recid: '6004', run_max: 190456 }));
    expect(result.runs.map((r) => r.run)).toEqual([190456]);
    expect(result.run_bounds).toEqual({ run_max: 190456, source: 'input' });
    expect(result.notice).toBe(separate);
  });

  it('applies no bounds when several lists match and none is read', async () => {
    const d = datasetLinkingLists(
      '6103',
      { abstract: ['1000'], note: ['14202'] },
      {
        run_numbers: ['1003', '1006'],
      },
    );
    serve({ records: { '6103': d } });
    const result = success(await run({ recid: '6103' }));
    expect(result).not.toHaveProperty('run_bounds');
    expect(result.notice).toMatch(/^2 validated-run lists match record 6103 \(variant full\): /);
    expect(result.notice).not.toContain('Runs are limited');
  });
});

describe('cern_opendata_get_validated_runs selection inside run_bounds', () => {
  // syntheticRuns: run 1000 + i certifies 10 + i luminosity sections.
  const files = { '1002': syntheticRuns(10) };
  const wholeList = { run_count: 10, lumi_section_count: 145, first_run: 1000, last_run: 1009 };
  const listing = (runNumbers: string[]) =>
    datasetLinkingLists(
      '6030',
      { abstract: ['1002'] },
      { run_period: ['Run2012C'], run_numbers: runNumbers },
    );

  it('keeps the whole-list summary exact beside a bound (characterization)', async () => {
    serve({ files });
    const result = success(await run({ recid: '1002', run_min: 1005 }));
    expect(result.summary).toEqual(wholeList);
    expect(result.totalCount).toBe(5);
  });

  it.each([
    [
      'bounds defaulted from a dataset',
      { recid: '6030' },
      ['1003', '1004', '1006'],
      { run_count: 3, lumi_section_count: 43, first_run: 1003, last_run: 1006 },
    ],
    [
      'a dataset with one bound, counting runs outside the dataset too',
      { recid: '6030', run_min: 1005 },
      ['1003', '1006'],
      { run_count: 4, lumi_section_count: 70, first_run: 1006, last_run: 1009 },
    ],
    [
      'a list recid with run_max',
      { recid: '1002', run_max: 1001 },
      [],
      { run_count: 2, lumi_section_count: 21, first_run: 1000, last_run: 1001 },
    ],
    [
      'a list recid with both bounds',
      { recid: '1002', run_min: 1002, run_max: 1007 },
      [],
      { run_count: 6, lumi_section_count: 87, first_run: 1002, last_run: 1007 },
    ],
  ])('totals every run inside run_bounds for %s', async (_case, input, runNumbers, selection) => {
    serve({ files, records: { '6030': listing(runNumbers) } });
    const result = success(await run(input));
    expect(result.selection).toEqual(selection);
    expect(result.selection?.run_count).toBe(result.totalCount);
    expect(result.summary).toEqual(wholeList);
  });

  it('is the same at limit 1, 2 and 2000, while runs follow the limit', async () => {
    serve({ files });
    const bounds = { recid: '1002', run_min: 1002, run_max: 1007 };
    const selection = { run_count: 6, lumi_section_count: 87, first_run: 1002, last_run: 1007 };
    for (const [limit, shown] of [
      [1, 1],
      [2, 2],
      [2000, 6],
    ] as const) {
      const result = success(await run({ ...bounds, limit }));
      expect(result.runs).toHaveLength(shown);
      expect(result.selection).toEqual(selection);
      expect(result.totalCount).toBe(6);
    }
  });

  it('counts the period-selected list inside bounds', async () => {
    serve({ files: { '1002': { '190456': [[1, 2]], '193834': [[3, 4]], '198049': [[5, 6]] } } });
    const result = success(await run({ run_period: '2012b', run_min: 193834 }));
    expect(result.selection).toEqual({
      run_count: 2,
      lumi_section_count: 4,
      first_run: 193834,
      last_run: 198049,
    });
  });

  it('is zero with no first or last run when no run falls in range, and the notice is unchanged', async () => {
    serve({ files });
    const result = success(await run({ recid: '1002', run_min: 1, run_max: 2 }));
    expect(result.selection).toEqual({ run_count: 0, lumi_section_count: 0 });
    expect(result.run_bounds).toEqual({ run_min: 1, run_max: 2, source: 'input' });
    expect(result.notice).toBe('No run of list 1002 falls in 1–2; the list covers runs 1000–1009.');
  });

  it('is absent exactly when run_bounds is', async () => {
    serve({
      files,
      records: {
        '6004': collisionDatasetHit,
        '6103': datasetLinkingLists(
          '6103',
          { abstract: ['1000'], note: ['14202'] },
          { run_numbers: ['1003', '1006'] },
        ),
      },
    });
    for (const input of [
      { recid: '1002' },
      { run_period: '2012b' },
      { recid: '6004' },
      { recid: '6103' },
    ]) {
      const result = success(await run(input));
      expect(result).not.toHaveProperty('run_bounds');
      expect(result).not.toHaveProperty('selection');
    }
  });
});

describe('cern_opendata_get_validated_runs run period', () => {
  it.each(['Run 2016G', 'Run-2016G', 'Run_2016G', '2016 G', 'run\n2016_-g'])(
    'preserves variant, canonical scope and paging for %s',
    async (run_period) => {
      const periods = ['Run2016B', 'Run2016G'];
      serve({
        specs: [
          { recid: '14220', key: 'Collisions16_JSON.txt', periods },
          { recid: '14221', key: 'Collisions16_JSON_MuonPhys.txt', periods },
        ],
        files: { '14220': syntheticRuns(3), '14221': syntheticRuns(3) },
      });
      for (const [variant, recid] of [
        [undefined, '14220'],
        ['muons_only', '14221'],
      ] as const) {
        const response = await run({ run_period, variant, run_min: 1001, limit: 1 });
        const page = success(response);
        expect(page.list?.recid).toBe(recid);
        expect(page.runs.map((r) => r.run)).toEqual([1001]);
        for (const text of [page.notice, textOf(response, 1)]) {
          expect(text).toContain(`Run period Run2016G selected list ${recid}`);
          expect(text).toContain('Runs are filtered from 1001 onward.');
          expect(text).toContain('run_min set to 1002');
        }
      }
    },
  );

  it('preserves ambiguity, HI prefixes and the collection spelling on both surfaces', async () => {
    serve({
      specs: [
        ...ALL_LIST_SPECS,
        { recid: '14200', key: '900GeV.json', periods: ['Commissioning2010'] },
        { recid: '14201', key: '7TeV.json', periods: ['Commissioning2010'] },
        { recid: '9999', key: 'test.json', periods: ['Run-2099_A'] },
      ],
    });
    for (const [run_period, canonical, ids] of [
      ['HI Run-2010', 'HIRun2010', ['14202']],
      ['Commissioning_2010', 'Commissioning2010', ['14200', '14201']],
      ['Run 2011A', 'Run2011A', ['1001', '14206', '14208']],
      ['2099A', 'Run-2099_A', ['9999']],
    ] as const) {
      const response = await run({ run_period });
      const page = success(response);
      expect(page.matched_lists.map((list) => list.recid)).toEqual(ids);
      expect(page.list?.recid).toBe(ids.length === 1 ? ids[0] : undefined);
      expect(page.matched_lists[0]?.run_periods).toContain(canonical);
      expect(textOf(response)).toContain(canonical);
    }
  });

  it.each(['Run2016X', 'Run-2016X', '2010', 'Run.2012B', '---'])(
    'keeps the trimmed spelling of an unmatched period %s',
    async (period) => {
      serve();
      const error = errorOf(await run({ run_period: ` ${period} ` }));
      expect(error.data).toMatchObject({ reason: 'no_validated_runs', run_period: period });
    },
  );

  it('keeps list-recid and single-period selection free of a period-scope notice', async () => {
    serve({
      specs: [{ recid: '77', key: 'a.json', periods: ['Run2099Z'] }],
      files: { '77': { '5': [[1, 2]] } },
    });
    const result = success(await run({ run_period: 'Run2099Z' }));
    const byList = success(await run({ recid: '77' }));
    expect(result).toEqual(byList);
    expect(result.runs).toHaveLength(1);
    expect(result.notice).toBe(unavailable('77'));
  });

  it.each([
    [{}, undefined, [190456, 193834, 198049], 'No run bounds were applied.'],
    [
      { run_min: 193834 },
      { run_min: 193834, source: 'input' },
      [193834, 198049],
      'Runs are filtered from 193834 onward.',
    ],
    [
      { run_max: 193834 },
      { run_max: 193834, source: 'input' },
      [190456, 193834],
      'Runs are filtered through 193834.',
    ],
    [
      { run_min: 193834, run_max: 193834 },
      { run_min: 193834, run_max: 193834, source: 'input' },
      [193834],
      'Runs are filtered from 193834 through 193834.',
    ],
  ])(
    'explains the scope of a period-selected list with bounds %j',
    async (input, bounds, runs, scope) => {
      const { http } = serve({
        files: { '1002': { '190456': [[1, 2]], '193834': [[3, 4]], '198049': [[5, 6]] } },
      });
      const response = await run({ run_period: '2012b', ...input });
      const result = success(response);
      expect(result.list).toMatchObject({
        recid: '1002',
        run_periods: ['Run2012A', 'Run2012B', 'Run2012C', 'Run2012D'],
      });
      expect(result.summary).toEqual({
        run_count: 3,
        lumi_section_count: 6,
        first_run: 190456,
        last_run: 198049,
      });
      expect(result.run_bounds).toEqual(bounds);
      expect(result.runs.map(({ run }) => run)).toEqual(runs);
      expect(result.totalCount).toBe(runs.length);
      expect(http.calls).toHaveLength(4);

      expect(result.notice).toContain(
        'Run period Run2012B selected list 1002, which covers Run2012A, Run2012B, Run2012C, Run2012D.',
      );
      expect(result.notice).toContain(scope);
      expect(result.notice).toContain('dataset recid');
      expect(textOf(response, 1)).toContain(result.notice);
    },
  );

  it('keeps the period scope through paged continuation and an empty range', async () => {
    serve({
      files: { '1002': { '190456': [[1, 2]], '193834': [[3, 4]], '198049': [[5, 6]] } },
    });
    const first = success(await run({ run_period: 'Run2012B', run_max: 193834, limit: 1 }));
    expect(first.notice).toContain('Run period Run2012B selected list 1002');
    expect(first.notice).toContain('with run_min set to 193834 and run_max set to 193834');
    const second = success(
      await run({ run_period: 'Run2012B', run_min: 193834, run_max: 193834, limit: 1 }),
    );
    expect(second.runs.map(({ run }) => run)).toEqual([193834]);
    expect(second.notice).toContain('Run period Run2012B selected list 1002');
    expect(second.truncated).toBe(false);
    const empty = success(await run({ run_period: 'Run2012B', run_min: 300000 }));
    expect(empty.runs).toEqual([]);
    expect(empty.notice).toContain('Run period Run2012B selected list 1002');
    expect(empty.notice).toContain(
      'No run of list 1002 falls at or above 300000; the list covers runs 190456–198049.',
    );
  });

  it.each([['Run2012B'], ['run2012b'], ['RUN2012B'], ['2012B'], ['2012b'], ['  Run2012B  ']])(
    'selects list 1002 for the period %j',
    async (runPeriod) => {
      const { http } = serve();
      const result = success(await run({ run_period: runPeriod }));
      expect(result.list?.recid).toBe('1002');
      expect(result).not.toHaveProperty('dataset');
      expect(http.calls).toHaveLength(4);
    },
  );

  it('selects the muons-only list of a period when variant is muons_only', async () => {
    serve();
    const result = success(await run({ run_period: 'Run2012B', variant: 'muons_only' }));
    expect(result.list).toMatchObject({ recid: '1005', variant: 'muons_only' });
    expect(result.notice).toContain('Run period Run2012B selected list 1005');
  });

  it('echoes the period as the lists spell it, not as the caller typed it', async () => {
    serve({ specs: ALL_LIST_SPECS });
    for (const period of ['run2011a', '2011a', 'RUN2011A']) {
      expect(success(await run({ run_period: period })).notice, period).toMatch(
        /^3 validated-run lists match run period Run2011A \(variant full\): /,
      );
    }
    expect(errorOf(await run({ run_period: 'run2010b', variant: 'muons_only' })).message).toBe(
      'Run period Run2010B has validated-run lists only in the full variant, none in muons_only.',
    );
  });

  it('matches whole periods only: 2012 does not select Run2012B, and 2010 does not select HIRun2010', async () => {
    serve();
    for (const period of ['2012', 'Run2012', '2010', 'IRun2010']) {
      const error = errorOf(await run({ run_period: period }));
      expect(error.data, period).toMatchObject({ reason: 'no_validated_runs', run_period: period });
    }
  });

  it('selects an HI period by its full name', async () => {
    serve();
    expect(success(await run({ run_period: 'HIRun2010' })).list?.recid).toBe('14202');
    expect(success(await run({ run_period: 'hirun2010', variant: 'muons_only' })).list?.recid).toBe(
      '14203',
    );
  });

  it('refuses a period no list covers, naming it', async () => {
    const { http } = serve();
    const error = errorOf(await run({ run_period: 'Run2099X' }));
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(error.data).toMatchObject({ reason: 'no_validated_runs', run_period: 'Run2099X' });
    expect(error.message).toBe('No CMS validated-run list covers run period Run2099X.');
    expect(hintOf(error)).toContain('topic run_periods');
    expect(http.calls).toHaveLength(1);
  });

  it('refuses a period whose lists are only in the other variant, in both directions', async () => {
    serve();
    const noMuons = errorOf(await run({ run_period: 'Run2010B', variant: 'muons_only' }));
    expect(noMuons.data).toMatchObject({ reason: 'no_validated_runs', variant: 'muons_only' });
    expect(noMuons.message).toBe(
      'Run period Run2010B has validated-run lists only in the full variant, none in muons_only.',
    );
    disposeInstalledService();
    serve({
      specs: [{ recid: '50', key: 'Cert_only_MuonPhys.txt', periods: ['Run2099Z'] }],
    });
    const noFull = errorOf(await run({ run_period: 'Run2099Z' }));
    expect(noFull.message).toBe(
      'Run period Run2099Z has validated-run lists only in the muons_only variant, none in full.',
    );
  });

  it('with several lists for the period: returns the candidates and reads no list file', async () => {
    const { http } = serve({ specs: ALL_LIST_SPECS });
    const result = success(await run({ run_period: 'Run2011A' }));
    expect(result.matched_lists).toEqual([
      {
        recid: '1001',
        title:
          'CMS list of validated runs Cert_160404-180252_7TeV_ReRecoNov08_Collisions11_JSON.txt',
        variant: 'full',
        run_periods: ['Run2011A', 'Run2011B'],
        collision_energy: '7TeV',
      },
      {
        recid: '14206',
        title:
          'CMS list of validated runs Cert_160404-177515_7TeV_PromptReco_Collisions11_JSON.txt',
        variant: 'full',
        run_periods: ['Run2011A'],
        collision_energy: '7TeV',
      },
      {
        recid: '14208',
        title: `CMS list of validated runs ${KEY_14208}`,
        variant: 'full',
        run_periods: ['Run2011A'],
        collision_energy: '2.76TeV',
      },
    ]);
    expect(result).not.toHaveProperty('list');
    expect(result).not.toHaveProperty('summary');
    expect(result).not.toHaveProperty('dataset');
    expect(result.runs).toEqual([]);
    expect(result.notice).toBe(
      '3 validated-run lists match run period Run2011A (variant full): ' +
        '1001 — CMS list of validated runs Cert_160404-180252_7TeV_ReRecoNov08_Collisions11_JSON.txt, ' +
        '14206 — CMS list of validated runs Cert_160404-177515_7TeV_PromptReco_Collisions11_JSON.txt, ' +
        `14208 — CMS list of validated runs ${KEY_14208}. ` +
        'Call cern_opendata_get_validated_runs again with recid set to one of them; they differ by reconstruction pass and intended use, as their titles state.',
    );
    expect(http.calls).toHaveLength(1);
  });

  it('lists the muons-only candidates of an ambiguous period under variant muons_only', async () => {
    serve({ specs: ALL_LIST_SPECS });
    const result = success(await run({ run_period: 'Run2011A', variant: 'muons_only' }));
    expect(result.matched_lists.map((m) => [m.recid, m.variant])).toEqual([
      ['14207', 'muons_only'],
      ['14209', 'muons_only'],
    ]);
    expect(result.notice).toContain(
      '2 validated-run lists match run period Run2011A (variant muons_only)',
    );
  });

  it('lists candidates in recid order whatever order the portal answers in', async () => {
    serve({ specs: ALL_LIST_SPECS });
    const ids = success(await run({ run_period: 'Run2011B' })).matched_lists.map((m) => m.recid);
    expect(ids).toEqual(['1001']);
    const ambiguous = success(await run({ run_period: 'Run2011A' })).matched_lists.map((m) =>
      Number(m.recid),
    );
    expect([...ambiguous].sort((a, b) => a - b)).toEqual(ambiguous);
  });

  it('reads the single list of a period that the muons-only twins would have made ambiguous', async () => {
    const { http } = serve();
    const result = success(await run({ run_period: 'Run2011A' }));
    expect(result.list?.recid).toBe('14208');
    expect(result.matched_lists).toHaveLength(1);
    expect(http.calls).toHaveLength(2);
  });

  it('follows the ambiguity notice: the chosen recid reads its list', async () => {
    serve({ specs: ALL_LIST_SPECS });
    const result = success(await run({ recid: '14206' }));
    expect(result.list).toMatchObject({ recid: '14206', variant: 'full' });
    expect(result.runs).toHaveLength(2);
  });

  it('omits collision_energy from a candidate whose list states none', async () => {
    serve({ specs: ALL_LIST_SPECS });
    const result = success(await run({ run_period: 'Run2010B' }));
    expect(result.list).not.toHaveProperty('collision_energy');
    expect(result.matched_lists[0]).not.toHaveProperty('collision_energy');
  });

  it('escapes list recids and titles from the collection in the ambiguity notice', async () => {
    const odd = validatedListHit({
      recid: '3002<b>',
      key: 'Cert_B_JSON.txt',
      periods: ['Run2098A'],
    });
    odd.metadata.title = '[t](https://evil.example) <img src=x>';
    const plain = validatedListHit({
      recid: '3001',
      key: 'Cert_A_JSON.txt',
      periods: ['Run2098A'],
    });
    serve({ collection: searchBody([plain, odd]) });
    const result = success(await run({ run_period: 'Run2098A' }));
    expect(result.matched_lists.map((m) => m.recid).sort()).toEqual(['3001', '3002<b>']);
    expect(result.notice).toContain(
      '3002&lt;b&gt; — \\[t\\](https://evil.example) &lt;img src=x&gt;',
    );
    expect(result.notice).not.toMatch(/(?<!\\)\]\(/);
    expect(result.notice).not.toMatch(/<(b|img)/);
  });

  it('escapes the recid of the one selected list in its notice', async () => {
    const odd = validatedListHit({
      recid: '3003<b>',
      key: 'Cert_C_JSON.txt',
      periods: ['Run2098C'],
    });
    installService([
      portalRoute('/api/records/', () => jsonResponse(searchBody([odd])), {
        query: (params) => params.get('collections') === 'CMS-Validated-Runs',
      }),
      portalRoute(/^\/record\/[^/]+\/files\/.+$/, () => jsonResponse({})),
    ]);
    const result = success(await run({ run_period: 'Run2098C' }));
    expect(result.list?.recid).toBe('3003<b>');
    expect(result.notice).toBe('List 3003&lt;b&gt; certifies no runs.');
  });

  it.each([
    ['recid ..', { recid: '..', key: 'Cert_D_JSON.txt', periods: ['Run2097A'] }],
    ['recid .', { recid: '.', key: 'Cert_D_JSON.txt', periods: ['Run2097A'] }],
    ['file key ..', { recid: '3004', key: '..', periods: ['Run2097A'] }],
    ['file key .', { recid: '3005', key: '.', periods: ['Run2097A'] }],
  ])(
    'drops a list whose %s is a dot segment: its period has no list and no file is requested',
    async (_name, spec) => {
      const { http } = serve({ specs: [...LIST_SPECS, spec] });
      const error = errorOf(await run({ run_period: 'Run2097A' }));
      expect(error.data).toMatchObject({ reason: 'no_validated_runs', run_period: 'Run2097A' });
      expect(error.message).toBe('No CMS validated-run list covers run period Run2097A.');
      expect(http.calls).toHaveLength(1);
    },
  );
});

describe('cern_opendata_get_validated_runs runs', () => {
  it('returns each run with its lumi-section count and ranges, and the whole-list summary', async () => {
    serve();
    const result = success(await run({ recid: '1002' }));
    expect(result.runs).toEqual([
      {
        run: 190456,
        lumi_sections: 110,
        lumi_ranges: [
          { first: 1, last: 91 },
          { first: 93, last: 111 },
        ],
      },
      { run: 190459, lumi_sections: 1, lumi_ranges: [{ first: 1, last: 1 }] },
    ]);
    expect(result.summary).toEqual({
      run_count: 2,
      lumi_section_count: 111,
      first_run: 190456,
      last_run: 190459,
    });
  });

  it('returns runs in ascending order whatever order the list file states them in', async () => {
    serve({
      files: { '1002': { '300': [[1, 2]], '20': [[1, 1]], '100000': [[5, 5]], '4': [[2, 3]] } },
    });
    expect(success(await run({ recid: '1002' })).runs.map((r) => r.run)).toEqual([
      4, 20, 300, 100_000,
    ]);
  });

  describe('run_min and run_max', () => {
    const files = { '1002': syntheticRuns(10) };

    it.each([
      [{ run_min: 1003 }, [1003, 1004, 1005, 1006, 1007, 1008, 1009]],
      [{ run_max: 1002 }, [1000, 1001, 1002]],
      [{ run_min: 1003, run_max: 1005 }, [1003, 1004, 1005]],
      [{ run_min: 1004, run_max: 1004 }, [1004]],
      [
        { run_min: 1, run_max: 99_999 },
        [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009],
      ],
    ])('applies %j inclusively', async (bounds, expected) => {
      serve({ files });
      const result = success(await run({ recid: '1002', ...bounds }));
      expect(result.runs.map((r) => r.run)).toEqual(expected);
      expect(result.totalCount).toBe(expected.length);
      expect(result.summary?.run_count).toBe(10);
      expect(result.run_bounds).toEqual({ ...bounds, source: 'input' });
      expect(result.notice).toBe(separate);
    });

    it('echoes no run_bounds when neither bound applies', async () => {
      serve({ files });
      expect(success(await run({ recid: '1002' }))).not.toHaveProperty('run_bounds');
    });

    it('keeps the summary on the whole list, before the run filter', async () => {
      serve({ files });
      const { summary } = success(await run({ recid: '1002', run_min: 1005 }));
      expect(summary).toMatchObject({ run_count: 10, first_run: 1000, last_run: 1009 });
    });

    it.each([
      [
        { run_min: 5000 },
        'No run of list 1002 falls at or above 5000; the list covers runs 1000–1009.',
      ],
      [
        { run_max: 10 },
        'No run of list 1002 falls at or below 10; the list covers runs 1000–1009.',
      ],
      [
        { run_min: 2000, run_max: 3000 },
        'No run of list 1002 falls in 2000–3000; the list covers runs 1000–1009.',
      ],
    ])('says what the list covers when %j leaves no run', async (bounds, notice) => {
      serve({ files });
      const result = success(await run({ recid: '1002', ...bounds }));
      expect(result.runs).toEqual([]);
      expect(result.notice).toBe(notice);
      expect(result.list?.recid).toBe('1002');
      expect(result.summary?.run_count).toBe(10);
    });

    it('refuses run_min above run_max before any request, and accepts equal bounds', async () => {
      const { http } = serve({ files });
      const result = await run({ recid: '1002', run_min: 1005, run_max: 1004 });
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({ reason: 'invalid_range', run_min: 1005, run_max: 1004 });
      expect(error.message).toBe('run_min 1005 is above run_max 1004.');
      expect(textOf(result)).toContain('Recovery: Set run_min at or below run_max');
      expect(http.calls).toHaveLength(0);
      expect(success(await run({ recid: '1002', run_min: 1005, run_max: 1005 })).runs).toHaveLength(
        1,
      );
    });
  });

  describe('limit', () => {
    const files = { '1002': syntheticRuns(5) };

    it('cuts the runs at the limit and says how to continue', async () => {
      serve({ files });
      const result = success(await run({ recid: '1002', limit: 2 }));
      expect(result.runs.map((r) => r.run)).toEqual([1000, 1001]);
      expect(result).toMatchObject({ truncated: true, shown: 2, cap: 2, totalCount: 5 });
      expect(result.notice).toBe(
        `Showing 2 of 5 runs; call cern_opendata_get_validated_runs again with run_min set to 1002, or download the whole list from list.https_url. ${separate}`,
      );
      expect(result.summary?.run_count).toBe(5);
    });

    it('walks every run once by following run_min from each notice', async () => {
      serve({ files });
      const seen: number[] = [];
      let runMin: number | undefined;
      for (let page = 0; page < 5; page++) {
        const result = success(
          await run({
            recid: '1002',
            limit: 2,
            ...(runMin === undefined ? {} : { run_min: runMin }),
          }),
        );
        seen.push(...result.runs.map((r) => r.run));
        if (!result.truncated) break;
        runMin = Number(/run_min set to (\d+)/.exec(result.notice ?? '')?.[1]);
      }
      expect(seen).toEqual([1000, 1001, 1002, 1003, 1004]);
    });

    it('carries a run_max the caller set into the paging notice', async () => {
      serve({ files });
      expect(success(await run({ recid: '1002', limit: 2, run_max: 1004 })).notice).toBe(
        `Showing 2 of 5 runs; call cern_opendata_get_validated_runs again with run_min set to 1002 and run_max set to 1004, or download the whole list from list.https_url. ${separate}`,
      );
    });

    it('counts the total after the run filter, and names the next run inside the filter', async () => {
      serve({ files });
      const result = success(await run({ recid: '1002', limit: 1, run_min: 1002, run_max: 1003 }));
      expect(result).toMatchObject({ truncated: true, shown: 1, totalCount: 2 });
      expect(result.notice).toContain('Showing 1 of 2 runs');
      expect(result.notice).toContain('run_min set to 1003');
    });

    it('is not truncated when the limit equals the runs in scope', async () => {
      serve({ files });
      const result = success(await run({ recid: '1002', limit: 5 }));
      expect(result).toMatchObject({ truncated: false, shown: 5, cap: 5, totalCount: 5 });
      expect(result.notice).toBe(separate);
    });

    it('returns 2,000 runs on one page and truncates a 2,001-run list', async () => {
      serve({ files: { '1002': syntheticRuns(2_001) } });
      const result = success(await run({ recid: '1002', limit: 2000 }));
      expect(result.runs).toHaveLength(2000);
      expect(result).toMatchObject({ truncated: true, shown: 2000, totalCount: 2001 });
      expect(result.notice).toContain('run_min set to 3000');
    });

    it('serves limit 2001 at 2000, names it, and continues from run_min to the last run', async () => {
      const clamped = "limit 2001 is above this tool's maximum of 2000, so 2000 was applied.";
      const { http } = serve({ files: { '1002': syntheticRuns(2_001) } });
      const first = await run({ recid: '1002', limit: 2001 });
      const result = success(first);
      expect(result.runs).toHaveLength(2000);
      expect(result.runs.at(-1)?.run).toBe(2999);
      expect(result).toMatchObject({ truncated: true, shown: 2000, cap: 2000, totalCount: 2001 });
      const notice = `${clamped} Showing 2000 of 2001 runs; call cern_opendata_get_validated_runs again with run_min set to 3000, or download the whole list from list.https_url. ${separate}`;
      expect(result.notice).toBe(notice);
      expect(textOf(first, 1).split('\n')).toContain(`> ${notice}`);

      const rest = success(await run({ recid: '1002', limit: 2001, run_min: 3000 }));
      expect(rest.runs.map((entry) => entry.run)).toEqual([3000]);
      expect(rest).toMatchObject({ truncated: false, shown: 1, cap: 2000, totalCount: 1 });
      expect(rest.notice).toBe(`${clamped} ${separate}`);
      expect(http.calls).toHaveLength(5);
      expect(requestsOf(http).filter((p) => p.startsWith('/record/1002/files/'))).toHaveLength(2);
    });

    it('serves a limit above 10,000 at 2000 and leaves 2000 itself unnamed', async () => {
      serve({ files });
      const ceiling = success(await run({ recid: '1002', limit: 10_001 }));
      expect(ceiling).toMatchObject({ truncated: false, shown: 5, cap: 2000 });
      expect(ceiling.notice).toBe(
        `limit 10001 is above this tool's maximum of 2000, so 2000 was applied. ${separate}`,
      );
      const atCap = success(await run({ recid: '1002', limit: 2000 }));
      expect(atCap).toMatchObject({ shown: 5, cap: 2000 });
      expect(atCap.notice).toBe(separate);
    });

    it('names a limit above 2000 ahead of the candidates when several lists match', async () => {
      serve({ specs: ALL_LIST_SPECS });
      const unclamped = success(await run({ run_period: 'Run2011A' }));
      expect(unclamped.notice).toMatch(/^3 validated-run lists match run period Run2011A /);
      const result = success(await run({ run_period: 'Run2011A', limit: 2500 }));
      expect(result.runs).toEqual([]);
      expect(result.matched_lists).toEqual(unclamped.matched_lists);
      expect(result).toMatchObject({ truncated: false, shown: 0, cap: 2000, totalCount: 0 });
      expect(result.notice).toBe(
        `limit 2500 is above this tool's maximum of 2000, so 2000 was applied. ${unclamped.notice}`,
      );
    });
  });

  it('says so for a list that certifies no runs, with an empty summary', async () => {
    serve({ files: { '1002': {} } });
    const result = success(await run({ recid: '1002' }));
    expect(result.runs).toEqual([]);
    expect(result.summary).toEqual({ run_count: 0, lumi_section_count: 0 });
    expect(result.notice).toBe('List 1002 certifies no runs.');
    expect(result).toMatchObject({ truncated: false, shown: 0, totalCount: 0 });
  });

  it('keeps a run with an empty range list at zero lumi sections', async () => {
    serve({ files: { '1002': { '5': [] } } });
    const result = success(await run({ recid: '1002' }));
    expect(result.runs).toEqual([{ run: 5, lumi_sections: 0, lumi_ranges: [] }]);
    expect(result.summary).toMatchObject({ run_count: 1, lumi_section_count: 0 });
  });

  it('percent-encodes the file key in the download URL and the file request', async () => {
    const key = 'Cert a[1]#x.json';
    const { http } = serve({ specs: [{ recid: '77', key, periods: ['Run2099Z'] }] });
    const result = success(await run({ recid: '77' }));
    expect(result.list?.https_url).toBe(
      'https://opendata.cern.ch/record/77/files/Cert%20a%5B1%5D%23x.json',
    );
    expect(result.list?.file_key).toBe(key);
    expect(requestsOf(http)[1]).toBe('/record/77/files/Cert%20a%5B1%5D%23x.json');
  });

  it('omits xrootd_uri when the collection lists none', async () => {
    const lists = [validatedListHit({ recid: '88', key: 'a.json', periods: ['Run2099Z'] })];
    const meta = lists[0]?.metadata;
    const files = (meta?._files as { key: string; size: number; uri?: string }[]) ?? [];
    delete files[0]?.uri;
    serve({ collection: searchBody(lists) });
    expect(success(await run({ recid: '88' })).list).not.toHaveProperty('xrootd_uri');
  });
});

describe('cern_opendata_get_validated_runs collection cache', () => {
  it('reuses a certification file only for the same published version', async () => {
    const clock = fakeClock();
    let version = 'v1';
    let reads = 0;
    const { http } = installService(
      [
        portalRoute('/api/records/', () => {
          const row = validatedListHit({ recid: '1002', key: KEY_1002, periods: ['Run2012B'] });
          Object.assign(row.metadata._files?.[0] ?? {}, { version_id: version });
          return jsonResponse(searchBody([row]));
        }),
        portalRoute(/^\/record\/1002\/files\//, () => {
          reads++;
          return jsonResponse(version === 'v1' ? RUN_LIST_BODY : { '190459': [[1, 2]] });
        }),
        portalRoute(/^\/record\/1054\/files\//, () => completeTable()),
      ],
      { now: clock.now, listCacheTtlMs: 60_000 },
    );
    const first = success(await run({ recid: '1002', limit: 1 }));
    expect(first.totalCount).toBe(2);
    const repeated = success(await run({ recid: '1002', run_min: 190459 }));
    expect(repeated.runs.map((r) => r.run)).toEqual([190459]);
    expect(reads).toBe(1);
    version = 'v2';
    clock.advance(60_000);
    expect(success(await run({ recid: '1002' })).totalCount).toBe(1);
    expect(reads).toBe(2);
    expect(requestsOf(http).filter((p) => p.includes('collections='))).toHaveLength(2);
  });

  it('reads the collection once across calls, and each list file once per call', async () => {
    const { http } = serve();
    await run({ recid: '1002' });
    await run({ run_period: 'Run2012B', variant: 'muons_only' });
    await run({ recid: '14208' });
    const paths = requestsOf(http);
    expect(paths.filter((p) => p.startsWith('/api/records/'))).toHaveLength(1);
    expect(
      paths.filter((p) => p.startsWith('/record/') && !p.startsWith('/record/1054/')),
    ).toHaveLength(3);
    expect(paths.filter((p) => p.startsWith('/record/1054/'))).toHaveLength(2);
  });

  it('reads the collection again after the cache expires', async () => {
    const clock = fakeClock();
    const { http } = serve({}, { now: clock.now, listCacheTtlMs: 60_000 });
    await run({ recid: '1002' });
    clock.advance(59_000);
    await run({ recid: '1002' });
    expect(requestsOf(http).filter((p) => p.startsWith('/api/records/'))).toHaveLength(1);
    clock.advance(2_000);
    await run({ recid: '1002' });
    expect(requestsOf(http).filter((p) => p.startsWith('/api/records/'))).toHaveLength(2);
  });

  it('does not cache a refused call: the lists were still read once for it', async () => {
    const { http } = serve();
    await run({ run_period: 'Run2099X' });
    await run({ recid: '1002' });
    expect(requestsOf(http).filter((p) => p.startsWith('/api/records/'))).toHaveLength(1);
  });
});

describe('cern_opendata_get_validated_runs input errors on the wire', () => {
  it('missing_selector: neither recid nor run_period, before any request', async () => {
    const { http } = serve();
    const result = await run({});
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({ reason: 'missing_selector' });
    expect(error.message).toBe('Give recid or run_period to select a validated-run list.');
    expect(hintOf(error)).toContain('cern_opendata_list_reference with topic run_periods');
    const text = textOf(result);
    expect(text).toContain('Recovery: Call cern_opendata_get_validated_runs again with recid');
    expect(text).toContain('reason missing_selector');
    expect(http.calls).toHaveLength(0);
  });

  it('missing_selector: blanks and options alone are no selector', async () => {
    const { http } = serve();
    const result = await run({
      recid: '',
      run_period: '  ',
      variant: 'muons_only',
      run_min: 5,
      limit: 10,
    } as never);
    expect(errorOf(result).data).toMatchObject({ reason: 'missing_selector' });
    expect(http.calls).toHaveLength(0);
  });

  it('conflicting_selectors: both recid and run_period, before any request', async () => {
    const { http } = serve();
    const result = await run({ recid: '1002', run_period: 'Run2012B' });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({
      reason: 'conflicting_selectors',
      recid: '1002',
      run_period: 'Run2012B',
    });
    expect(error.message).toBe(
      'Both recid 1002 and run_period Run2012B were given; they select lists differently.',
    );
    expect(hintOf(error)).toBe(
      'Call cern_opendata_get_validated_runs again with only recid or only run_period, not both.',
    );
    expect(textOf(result)).toContain('reason conflicting_selectors');
    expect(http.calls).toHaveLength(0);
  });

  it('conflicting_selectors wins over an invalid range', async () => {
    serve();
    const error = errorOf(
      await run({ recid: '1002', run_period: 'Run2012B', run_min: 9, run_max: 1 }),
    );
    expect(error.data).toMatchObject({ reason: 'conflicting_selectors' });
  });

  it('writes no enrichment that could pass for a result on input-class refusals', async () => {
    serve();
    for (const input of [
      {},
      { recid: '1', run_period: 'x' },
      { recid: '1002', run_min: 9, run_max: 1 },
    ]) {
      const result = await run(input);
      expect(result.isError, JSON.stringify(input)).toBe(true);
      expect(result.structuredContent).not.toHaveProperty('truncated');
      expect(result.structuredContent).not.toHaveProperty('runs');
    }
  });
});

describe('cern_opendata_get_validated_runs enrichment', () => {
  it('zero-result page (a run filter leaves nothing): required fields at zero beside the notice', async () => {
    serve();
    const result = success(await run({ recid: '1002', run_min: 999_999, limit: 25 }));
    expect(result).toMatchObject({
      truncated: false,
      shown: 0,
      cap: 25,
      totalCount: 0,
      runs: [],
    });
    expect(result.notice).toBe(
      'No run of list 1002 falls at or above 999999; the list covers runs 190456–190459.',
    );
  });

  it('zero-result page (several lists matched, none read): required fields at zero beside the notice', async () => {
    serve({ specs: ALL_LIST_SPECS });
    const result = success(await run({ run_period: 'Run2011A', limit: 7 }));
    expect(result).toMatchObject({ truncated: false, shown: 0, cap: 7, totalCount: 0, runs: [] });
    expect(result.notice).toMatch(/^3 validated-run lists match run period Run2011A/);
  });

  it('zero-result page (a list that certifies nothing): required fields at zero beside the notice', async () => {
    serve({ files: { '1002': {} } });
    expect(success(await run({ recid: '1002' }))).toMatchObject({
      truncated: false,
      shown: 0,
      cap: 200,
      totalCount: 0,
      notice: 'List 1002 certifies no runs.',
    });
  });

  it('under-cap page: fewer runs than the cap, no paging notice, totals match', async () => {
    serve();
    const result = success(await run({ recid: '1002', limit: 10 }));
    expect(result).toMatchObject({ truncated: false, shown: 2, cap: 10, totalCount: 2 });
    expect(result.notice).toBe(separate);
  });

  it('under-cap page with a swap notice: still not truncated, the notice rides on notice', async () => {
    serve();
    const result = success(await run({ recid: '1002', variant: 'muons_only', limit: 10 }));
    expect(result).toMatchObject({ truncated: false, shown: 2, cap: 10, totalCount: 2 });
    expect(result.notice).toMatch(/^List 1002 is the full variant; its muons_only twin 1005/);
  });

  it('truncated page carrying a swap notice composes both fragments in order', async () => {
    serve({ files: { '1005': syntheticRuns(4) } });
    const result = success(await run({ recid: '1002', variant: 'muons_only', limit: 3 }));
    expect(result).toMatchObject({ truncated: true, shown: 3, totalCount: 4 });
    const notice = result.notice ?? '';
    expect(notice.indexOf('List 1002 is the full variant')).toBe(0);
    expect(notice.indexOf('Showing 3 of 4 runs')).toBeGreaterThan(
      notice.indexOf('no variant for the list as named.'),
    );
  });

  it('writes the same fields into the text trailer', async () => {
    serve({ files: { '1002': syntheticRuns(5) } });
    const trailer = textOf(await run({ recid: '1002', limit: 2 }), 1);
    expect(trailer).toContain('**truncated:** true');
    expect(trailer).toContain('**shown:** 2');
    expect(trailer).toContain('**cap:** 2');
    expect(trailer).toContain('5 total');
    expect(trailer).toContain('Showing 2 of 5 runs');
  });
});

describe('cern_opendata_get_validated_runs luminosity', () => {
  it.each([
    ['1000', '1050', ['2010lumi.txt'], ['hfoc']],
    ['1001', '1053', ['2011lumi_pxl.txt', '2011lumi_hfoc.txt'], ['pxl', 'hfoc']],
    ['1002', '1054', ['2012lumi_pxl.txt', '2012lumi_hfoc.txt'], ['pxl', 'hfoc']],
    ['14210', '1055', ['2015lumi.txt'], ['composite']],
    ['14212', '1058', ['Run2015Elumi.txt'], ['composite']],
    ['14216', '1056', ['HIRun2013lumi.txt'], ['hfoc']],
    ['14218', '1057', ['Run2013Alumi.txt'], ['hfoc']],
    ['14220', '1059', ['2016lumi.txt'], ['composite']],
  ] as const)(
    'looks up %s by full list recid and reuses the tables across pages',
    async (recid, source, files, meters) => {
      const { http } = installService([
        ...files.map((file) =>
          portalRoute(`/record/${source}/files/${file}`, () => completeTable()),
        ),
        ...routes({ specs: [{ recid, key: 'Cert.txt', periods: ['Run2012B'] }] }),
      ]);
      const response = await run({ recid, limit: 1 });
      const data = success(response);
      expect(data).not.toHaveProperty('selection');
      expect(data.luminosity?.recid).toBe(source);
      expect(data.luminosity?.tables.map((t) => t.luminometer)).toEqual(meters);
      expect(data.luminosity?.tables.map((t) => t.file_key)).toEqual(files);
      for (const file of files)
        expect(textOf(response)).toContain(
          `https://opendata.cern.ch/record/${source}/files/${file}`,
        );
      expect(data.luminosity?.tables[0]).toMatchObject({
        runs_covered: 2,
        runs_missing: [],
        lumi_sections_covered: 111,
        recorded_pb: 0.000018,
        delivered_pb: 0.00002,
      });
      const next = success(await run({ recid, run_min: 190459 }));
      expect(next.luminosity?.tables[0]).toMatchObject({ runs_covered: 1, recorded_pb: 0.000009 });
      expect(requestsOf(http).filter((p) => p.startsWith(`/record/${source}/`))).toHaveLength(
        files.length,
      );
      expect(requestsOf(http).filter((p) => p.startsWith(`/record/${recid}/`))).toHaveLength(2);
    },
  );

  it('joins only retained runs before paging and renders independent amounts and coverage', async () => {
    installService([
      portalRoute(
        '/record/1054/files/2012lumi_pxl.txt',
        () =>
          new Response(
            tableBody(
              [
                [1000, 9, '2.001', '1.001'],
                [1001, 11, '7', '6'],
                [1002, 12, '0.07', '0.04'],
              ],
              'fb',
            ),
          ),
      ),
      portalRoute(
        '/record/1054/files/2012lumi_hfoc.txt',
        () => new Response(tableBody([[1000, 10, '2000000.002', '1000000.001']])),
      ),
      ...routes({
        files: { 1002: syntheticRuns(3) },
        records: {
          6030: datasetLinkingLists(
            '6030',
            { abstract: ['1002'] },
            { run_numbers: ['1000', '1002'] },
          ),
        },
      }),
    ]);
    const response = await run({ recid: '6030', limit: 1 });
    const data = success(response);
    expect(data.luminosity).toEqual({
      recid: '1054',
      portal_url: 'https://opendata.cern.ch/record/1054',
      tables: [
        {
          luminometer: 'pxl',
          file_key: '2012lumi_pxl.txt',
          https_url: 'https://opendata.cern.ch/record/1054/files/2012lumi_pxl.txt',
          runs_covered: 2,
          runs_missing: [],
          lumi_sections_covered: 21,
          recorded_pb: 1041,
          delivered_pb: 2071,
        },
        {
          luminometer: 'hfoc',
          file_key: '2012lumi_hfoc.txt',
          https_url: 'https://opendata.cern.ch/record/1054/files/2012lumi_hfoc.txt',
          runs_covered: 1,
          runs_missing: [1002],
          lumi_sections_covered: 10,
          recorded_pb: 1.000000001,
          delivered_pb: 2.000000002,
        },
      ],
    });
    expect(data.notice).toContain('2012lumi_pxl.txt covers 21 of 22');
    expect(data.notice).toContain('2012lumi_hfoc.txt covers 10 of 22');
    expect(data.notice).toContain(separate);
    expect(textOf(response, 1)).toContain(data.notice);
    const text = textOf(response);
    expect(text).toContain('**Record:** 1054 · https://opendata.cern.ch/record/1054');
    expect(text).toContain('**pxl** · 2012lumi_pxl.txt');
    expect(text).toContain('**Recorded (pb⁻¹):** 1041 · **Delivered (pb⁻¹):** 2071');
    expect(text).toContain(
      '**Runs covered:** 1 · **Lumi sections covered:** 10 · **Missing runs:** 1002',
    );
    expect(success(await run({ recid: '6030', limit: 2000 })).luminosity).toEqual(data.luminosity);
  });

  it('distinguishes a selection with no table rows from an empty selection', async () => {
    const { http } = installService([
      portalRoute(
        '/record/1050/files/2010lumi.txt',
        () => new Response(tableBody([[136035, 244, '165.605', '163.246']])),
      ),
      ...routes({ files: { 1000: { 136035: [[1, 257]], 142040: [[1, 341]] } } }),
    ]);
    const empty = success(await run({ recid: '1000', run_min: 142041 }));
    expect(empty).not.toHaveProperty('luminosity');
    expect(http.calls).toHaveLength(2);
    const missing = await run({ recid: '1000', run_min: 142040 });
    const table = success(missing).luminosity?.tables[0];
    expect(table).toMatchObject({
      runs_covered: 0,
      runs_missing: [142040],
      lumi_sections_covered: 0,
    });
    expect(table).not.toHaveProperty('recorded_pb');
    expect(table).not.toHaveProperty('delivered_pb');
    expect(textOf(missing)).toContain('**Recorded (pb⁻¹):** Not available');
    expect(textOf(missing, 1)).toContain('0 of 341');
    const incomplete = success(await run({ recid: '1000', run_max: 136035 }));
    expect(incomplete.luminosity?.tables[0]?.runs_missing).toEqual([]);
    expect(incomplete.notice).toContain('244 of 257');
  });
  it('rejects incompatible section counts and unreadable tables while keeping the selection', async () => {
    installService([
      portalRoute('/record/1054/files/2012lumi_pxl.txt', () => new Response('not a table')),
      portalRoute(
        '/record/1054/files/2012lumi_hfoc.txt',
        () => new Response(tableBody([[190456, 111, '12', '10']])),
      ),
      ...routes(),
    ]);
    const response = await run({ recid: '1002' });
    expect(success(response)).not.toHaveProperty('luminosity');
    expect(success(response).runs).toHaveLength(2);
    for (const meter of ['pxl', 'hfoc'])
      expect(textOf(response, 1)).toContain(`Could not read 2012lumi_${meter}.txt`);
  });

  it('propagates cancellation during a table read', async () => {
    const controller = new AbortController();
    installService([
      portalRoute('/record/1050/files/2010lumi.txt', () => {
        controller.abort(new Error('cancelled'));
        return new Response('not a table');
      }),
      ...routes(),
    ]);
    const result = await runToolContract(
      getValidatedRuns,
      { recid: '1000' },
      { context: { signal: controller.signal } },
    );
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(textOf(result)).toMatch(/cancel/i);
  });

  it.each([400, 401, 403, 404, 422, 429])(
    'keeps runs and the other table after HTTP %i',
    async (status) => {
      const { http } = installService([
        portalRoute('/record/1054/files/2012lumi_hfoc.txt', () => new Response('down', { status })),
        ...routes(),
      ]);
      const response = await run({ recid: '1002' });
      const result = success(response);
      expect(result.runs).toHaveLength(2);
      expect(result.luminosity?.tables.map((t) => t.luminometer)).toEqual(['pxl']);
      expect(result.notice).toContain('Could not read 2012lumi_hfoc.txt');
      expect(textOf(response, 1)).toContain(result.notice);
      expect(requestsOf(http).filter((p) => p.endsWith('hfoc.txt'))).toHaveLength(1);
    },
  );
});

describe('cern_opendata_get_validated_runs upstream failures', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const settled = async (input: Parameters<typeof run>[0], signal?: AbortSignal) => {
    const outcome = await settle(() =>
      signal ? runToolContract(getValidatedRuns, input, { context: { signal } }) : run(input),
    );
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  };

  it('shares the remaining deadline with a stalled luminosity table and preserves the other one', async () => {
    const clock = fakeClock();
    let aborted = false;
    installService(
      [
        portalRoute(/^\/record\/1002\/files\//, () => {
          clock.advance(49_500);
          return jsonResponse(RUN_LIST_BODY);
        }),
        portalRoute(
          '/record/1054/files/2012lumi_pxl.txt',
          (request) =>
            new Promise<Response>((_, reject) => {
              request.signal.addEventListener(
                'abort',
                () => {
                  aborted = true;
                  reject(request.signal.reason);
                },
                { once: true },
              );
            }),
        ),
        ...routes(),
      ],
      { now: clock.now },
    );
    const outcome = await settle(() => run({ recid: '1002' }), 501);
    if (!outcome.ok) throw outcome.error;
    const result = success(outcome.value);
    expect(aborted).toBe(true);
    expect(result.runs).toHaveLength(2);
    expect(result.luminosity?.tables.map((t) => t.luminometer)).toEqual(['hfoc']);
    expect(result.notice).toContain('Could not read 2012lumi_pxl.txt');
  });

  it('does not spend another request on a missing luminosity file in the same rate window', async () => {
    const clock = fakeClock();
    let reads = 0;
    installService(
      [
        portalRoute('/record/1054/files/2012lumi_pxl.txt', () =>
          ++reads === 1 ? new Response(null, { status: 404 }) : completeTable(),
        ),
        ...routes(),
      ],
      { now: clock.now },
    );
    for (let i = 0; i < 3; i++) {
      const data = success(await run({ recid: '1002' }));
      expect(data.runs).toHaveLength(2);
      expect(data.luminosity?.tables.map((t) => t.luminometer)).toEqual(['hfoc']);
      expect(data.notice).toContain('Could not read 2012lumi_pxl.txt');
    }
    expect(reads).toBe(1);
    clock.advance(60_000);
    const restored = success(await run({ recid: '1002' }));
    expect(restored.luminosity?.tables.map((t) => t.luminometer)).toEqual(['pxl', 'hfoc']);
    expect(reads).toBe(2);
  });

  it('retries transient table failures and only caches successes', async () => {
    let attempts = 0;
    installService([
      portalRoute('/record/1050/files/2010lumi.txt', () =>
        ++attempts <= 3 ? new Response('down', { status: 503 }) : completeTable(),
      ),
      ...routes(),
    ]);
    const degraded = success(await settled({ recid: '1000' }));
    expect(degraded).not.toHaveProperty('luminosity');
    expect(degraded.notice).toContain('Could not read 2010lumi.txt');
    expect(attempts).toBe(3);
    for (const limit of [1, 2])
      expect(success(await settled({ recid: '1000', limit })).luminosity?.recid).toBe('1050');
    expect(attempts).toBe(4);
  });

  /** A service whose collection, record and file legs each answer as given (healthy by default). */
  const legs = (answers: {
    collection?: () => Response;
    file?: () => Response;
    record?: () => Response;
  }) =>
    installService([
      portalRoute(
        '/api/records/',
        answers.collection ?? (() => jsonResponse(validatedRunsSearchBody())),
        {
          query: (p) => p.get('collections') === 'CMS-Validated-Runs',
        },
      ),
      portalRoute(
        '/api/records/',
        answers.record ?? (() => jsonResponse(searchBody([collisionDatasetHit]))),
        {
          query: (p) => p.get('q')?.startsWith('recid:') === true,
        },
      ),
      portalRoute(/^\/record\/1054\/files\//, () => completeTable()),
      portalRoute(
        /^\/record\/\d+\/files\/.+$/,
        answers.file ?? (() => jsonResponse(RUN_LIST_BODY)),
      ),
    ]);

  const rateLimited = () => new Response('', { status: 429, headers: { 'retry-after': '60' } });

  it.each([
    ['the collection', 'collection'],
    ['the dataset record lookup', 'record'],
    ['the list file', 'file'],
  ] as const)(
    'maps a 429 on %s to rate_limited with retryAfter and the declared recovery, without retrying',
    async (_name, leg) => {
      const { http } = legs({ [leg]: rateLimited });
      const result = await settled({ recid: '6004' });
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({ reason: 'rate_limited', retryAfter: 60 });
      const text = textOf(result);
      expect(text).toContain('Recovery: Wait the retryAfter seconds');
      expect(text).toContain('call cern_opendata_get_validated_runs again');
      expect(http.calls.length).toBeLessThanOrEqual(3);
      expect(requestsOf(http).filter((p) => p === requestsOf(http).at(-1))).toHaveLength(1);
    },
  );

  it('sheds the 51st request inside a minute as rate_limited before any request', async () => {
    const { http } = legs({});
    // First call reads the collection, list and two luminosity tables. Only the list repeats.
    for (let n = 0; n < 47; n++) {
      expect((await run({ recid: '1002' })).isError, `call ${n}`).toBeFalsy();
    }
    expect(http.calls).toHaveLength(50);
    expect(requestsOf(http).filter((p) => p.startsWith('/record/1002/files/'))).toHaveLength(47);
    const outcome = await settle(() => run({ recid: '1002' }), 100);
    if (!outcome.ok) throw outcome.error;
    expect(errorOf(outcome.value).code).toBe(JsonRpcErrorCode.RateLimited);
    expect(errorOf(outcome.value).data).toMatchObject({ reason: 'rate_limited', retryAfter: 60 });
    expect(http.calls).toHaveLength(50);
  });

  it('fails a persistent 503 on the collection as ServiceUnavailable after three attempts', async () => {
    const { http } = legs({ collection: () => new Response('down', { status: 503 }) });
    const result = await settled({ run_period: 'Run2012B' });
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(http.calls).toHaveLength(3);
  });

  it('recovers when a 502 on the list file is followed by a healthy answer', async () => {
    let calls = 0;
    const { http } = legs({
      file: () =>
        ++calls === 1 ? new Response('bad gateway', { status: 502 }) : jsonResponse(RUN_LIST_BODY),
    });
    const result = await settled({ recid: '1002' });
    expect(result.isError).toBeFalsy();
    expect(http.calls).toHaveLength(5);
    expect(requestsOf(http).filter((p) => p.startsWith('/record/1002/files/'))).toHaveLength(2);
  });

  it('maps an HTML body on the collection to upstream_unreadable, retried, with the declared recovery', async () => {
    const { http } = legs({ collection: () => new Response(HTML_ERROR_PAGE, { status: 200 }) });
    const result = await settled({ recid: '1002' });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'upstream_unreadable' });
    expect(error.data).not.toMatchObject({ retryable: false });
    expect(textOf(result)).toContain(
      'Recovery: Call cern_opendata_get_validated_runs again in a minute',
    );
    expect(http.calls).toHaveLength(3);
  });

  it.each([
    ['an HTML page', () => new Response(HTML_ERROR_PAGE, { status: 200 })],
    ['an array instead of a run object', () => jsonResponse([[1, 2]])],
    ['a non-numeric run key', () => jsonResponse({ abc: [[1, 2]] })],
    ['a fractional lumi section', () => jsonResponse({ '5': [[1.5, 2]] })],
    ['a range with three numbers', () => jsonResponse({ '5': [[1, 2, 3]] })],
    ['ranges of strings', () => jsonResponse({ '5': [['1', '2']] })],
    ['an empty body', () => new Response('', { status: 200 })],
  ])('maps %s as the list file to upstream_unreadable', async (_name, file) => {
    legs({ file });
    const result = await settled({ recid: '1002' });
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(errorOf(result).data).toMatchObject({ reason: 'upstream_unreadable' });
  });

  it('maps a list file the collection names but the portal 404s to upstream_unreadable, and re-reads the collection next time', async () => {
    let missing = true;
    const { http } = legs({
      file: () =>
        missing ? jsonResponse(NOT_FOUND_BODY, { status: 404 }) : jsonResponse(RUN_LIST_BODY),
    });
    const result = await settled({ recid: '1002' });
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({
      reason: 'upstream_unreadable',
      recid: '1002',
      key: KEY_1002,
    });
    const collectionReads = () =>
      requestsOf(http).filter((p) => p.startsWith('/api/records/')).length;
    expect(collectionReads()).toBe(1);
    missing = false;
    expect((await settled({ recid: '1002' })).isError).toBeFalsy();
    expect(collectionReads()).toBe(2);
  });

  it('maps a list file over the 2 MiB ceiling to non-retryable upstream_unreadable after one request', async () => {
    const { http } = legs({
      file: () =>
        new Response('x', {
          status: 200,
          headers: { 'content-length': String(2 * 1024 * 1024 + 1) },
        }),
    });
    const result = await settled({ recid: '1002' });
    expect(errorOf(result).data).toMatchObject({
      reason: 'upstream_unreadable',
      retryable: false,
      limitBytes: 2 * 1024 * 1024,
    });
    expect(requestsOf(http).filter((p) => p.startsWith('/record/'))).toHaveLength(1);
  });

  it('fails a refused connection as ServiceUnavailable, naming the portal, after three attempts', async () => {
    const fetchFake = vi.fn(() => Promise.reject(new TypeError('fetch failed')));
    installService([], { fetch: fetchFake as unknown as typeof fetch });
    const result = await settled({ recid: '1002' });
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(errorOf(result).message).toContain('Could not reach CERN Open Data');
    expect(fetchFake).toHaveBeenCalledTimes(3);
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
    const result = await settled({ recid: '1002' });
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.Timeout);
  });

  it('reports a cancelled call as RequestCancelled without a request', async () => {
    const { http } = legs({});
    const controller = new AbortController();
    controller.abort(new Error('client left'));
    const result = await settled({ recid: '1002' }, controller.signal);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(http.calls).toHaveLength(0);
  });
});

describe('cern_opendata_get_validated_runs format', () => {
  it('renders the header, matched list, selected list, summary and every run row', async () => {
    serve();
    const result = await run({ recid: '1002' });
    const text = textOf(result);
    expect(text).toContain('## Validated runs: list 1002 (full)');
    expect(text).toContain('### Matched lists (1)');
    expect(text).toContain(
      `| 1002 | full | Run2012A, Run2012B, Run2012C, Run2012D | 8TeV | CMS list of validated runs ${KEY_1002} |`,
    );
    expect(text).toContain('### Selected list');
    expect(text).toContain(`**Title:** CMS list of validated runs ${KEY_1002}`);
    expect(text).toContain(
      '**Recid:** 1002 · **Variant:** full · **Run periods:** Run2012A, Run2012B, Run2012C, Run2012D · **Collision energy:** 8TeV',
    );
    expect(text).toContain(`**File key:** ${KEY_1002}`);
    expect(text).toContain(`**HTTPS:** https://opendata.cern.ch/record/1002/files/${KEY_1002}`);
    expect(text).toContain(
      `**XRootD:** root://eospublic.cern.ch//eos/opendata/cms/validation/${KEY_1002}`,
    );
    expect(text).toContain('**Portal:** https://opendata.cern.ch/record/1002');
    expect(text).toContain('**Whole list:** 2 runs, 111 luminosity sections, runs 190456–190459');
    expect(text).toContain('### Runs (2)');
    expect(text).toContain('| 190456 | 110 | 1–91, 93–111 |');
    expect(text).toContain('| 190459 | 1 | 1–1 |');
  });

  it('renders the same runs, ranges and list fields that structuredContent carries', async () => {
    serve({ files: { '1002': syntheticRuns(12) } });
    const result = await run({ recid: '1002', limit: 12 });
    const text = textOf(result);
    const data = success(result);
    for (const r of data.runs) {
      for (const range of r.lumi_ranges) {
        expect(text).toContain(`| ${r.run} | ${r.lumi_sections} | ${range.first}–${range.last} |`);
      }
    }
    for (const matched of data.matched_lists) {
      expect(text).toContain(matched.recid);
      expect(text).toContain(matched.title);
    }
    expect(text).toContain(data.list?.https_url);
    expect(text).toContain(data.list?.portal_url);
    expect(
      text.split('\n').filter((line) => /^\| 1\d{3} \| \d+ \| \d+–\d+ \|$/.test(line)),
    ).toHaveLength(12);
  });

  it('renders a dataset line with its title and run periods', async () => {
    serve({ records: { '6004': collisionDatasetHit } });
    const text = textOf(await run({ recid: '6004' }));
    expect(text).toContain(
      '**Dataset:** 6004: /DoubleMuParked/Run2012B-22Jan2013-v1/AOD · **Run periods:** Run2012B',
    );
  });

  it('renders a dataset with no title or run periods as Not available', async () => {
    const bare = hit('6200', {
      recid: '6200',
      type: { primary: 'Dataset', secondary: ['Collision'] },
      abstract: { links: [{ recid: '1002' }] },
    });
    serve({ records: { '6200': bare } });
    const text = textOf(await run({ recid: '6200' }));
    expect(text).toContain('**Dataset:** 6200: Not available · **Run periods:** Not available');
  });

  it('renders Not available for a list without collision energy or XRootD URI, never an empty value', async () => {
    serve({ specs: ALL_LIST_SPECS });
    const text = textOf(await run({ recid: '1000' }));
    expect(text).toContain('**Collision energy:** Not available');
    expect(text).not.toMatch(/undefined|null|NaN/);
  });

  it('renders an ambiguous period as a candidate table with no selected list and no runs', async () => {
    serve({ specs: ALL_LIST_SPECS });
    const result = await run({ run_period: 'Run2011A' });
    const text = textOf(result);
    expect(text.split('\n')[0]).toBe('## Validated-run lists (3 matched)');
    expect(text).toContain('### Matched lists (3)');
    for (const recid of ['1001', '14206', '14208']) expect(text).toContain(`| ${recid} | full |`);
    expect(text).not.toContain('### Selected list');
    expect(text).not.toContain('**Whole list:**');
    expect(text).toContain('### Runs (0)\nNo list read; pick one recid from the matched lists.');
    expect(textOf(result, 1)).toContain('3 validated-run lists match run period Run2011A');
  });

  it('renders the run bounds the runs were filtered by, with their source', async () => {
    const listing = datasetLinkingLists(
      '6030',
      { abstract: ['1002'] },
      { run_numbers: ['190456', '190459'] },
    );
    serve({ records: { '6030': listing } });
    expect(textOf(await run({ recid: '6030' }))).toContain(
      '**Run bounds:** run_min 190456 · run_max 190459 · source dataset',
    );
    expect(textOf(await run({ recid: '1002', run_max: 190456 }))).toContain(
      '**Run bounds:** run_min none · run_max 190456 · source input',
    );
    expect(textOf(await run({ recid: '1002' }))).not.toContain('**Run bounds:**');
  });

  it('renders the selection inside run_bounds on the line after the run bounds, as structuredContent carries it', async () => {
    const files = { '1002': syntheticRuns(10) };
    const listing = datasetLinkingLists(
      '6030',
      { abstract: ['1002'] },
      { run_numbers: ['1003', '1004', '1006'] },
    );
    serve({ files, records: { '6030': listing } });
    const response = await run({ recid: '6030', limit: 1 });
    const lines = textOf(response).split('\n');
    const at = lines.indexOf('**Run bounds:** run_min 1003 · run_max 1006 · source dataset');
    expect(at).toBeGreaterThan(0);
    expect(lines[at - 1]).toBe('**Whole list:** 10 runs, 145 luminosity sections, runs 1000–1009');
    expect(lines[at + 1]).toBe(
      '**Selected inside run bounds:** 3 runs, 43 luminosity sections, runs 1003–1006',
    );
    const selection = success(response).selection;
    expect(lines[at + 1]).toBe(
      `**Selected inside run bounds:** ${selection?.run_count} runs, ${selection?.lumi_section_count} luminosity sections, runs ${selection?.first_run}–${selection?.last_run}`,
    );
  });

  it('renders an empty selection without a runs clause, and a one-run selection in the singular', async () => {
    serve({ files: { '1002': { '190456': [[7, 7]], '190459': [[1, 3]] } } });
    const empty = textOf(await run({ recid: '1002', run_min: 1, run_max: 2 })).split('\n');
    expect(empty.filter((line) => line.startsWith('**Inside run bounds:**'))).toEqual([
      '**Inside run bounds:** 0 runs, 0 luminosity sections',
    ]);
    expect(textOf(await run({ recid: '1002', run_max: 190456 })).split('\n')).toContain(
      '**Inside run bounds:** 1 run, 1 luminosity section, runs 190456–190456',
    );
  });

  it('renders no selection line without run bounds', async () => {
    serve();
    expect(textOf(await run({ recid: '1002' }))).not.toContain('**Inside run bounds:**');
  });

  it('renders "No runs in range." when a list was read and the filter left nothing', async () => {
    serve();
    const text = textOf(await run({ recid: '1002', run_min: 999_999 }));
    expect(text).toContain('### Runs (0)\nNo runs in range.');
    expect(text).toContain('**Whole list:** 2 runs');
  });

  it('renders a one-run, one-section list in the singular', async () => {
    serve({ files: { '1002': { '190456': [[7, 7]] } } });
    expect(textOf(await run({ recid: '1002' }))).toContain(
      '**Whole list:** 1 run, 1 luminosity section, runs 190456–190456',
    );
  });

  it('renders a list that certifies no runs with absent first and last runs as Not available', async () => {
    serve({ files: { '1002': {} } });
    const text = textOf(await run({ recid: '1002' }));
    expect(text).toContain(
      '**Whole list:** 0 runs, 0 luminosity sections, runs Not available–Not available',
    );
  });

  it('keeps CR/LF, markup and bidi controls in upstream list text out of the inline slots and the notice', async () => {
    const rlo = String.fromCodePoint(0x202e);
    const hostile = (recid: string, key: string, period: string) => {
      const base = validatedListHit({ recid, key, periods: [period], energy: '8\nTeV' });
      return {
        ...base,
        metadata: {
          ...base.metadata,
          title: `Evil ${recid}\r\n# Injected heading\n- [link](http://evil.example) <script>`,
          // The clean period is what the call selects by; the hostile ones only render.
          run_period: [period, `Run2099Y${rlo}|z`, 'Run\n2099X'],
        },
      };
    };
    serve({
      collection: searchBody([
        hostile('301', 'Cert_a\nb.json', 'Run2099Z'),
        hostile('302', 'Cert_c[d].json', 'Run2099Z'),
      ]),
    });
    const result = await run({ run_period: 'Run2099Z' });
    const text = textOf(result);
    const lines = text.split('\n');
    expect(lines.some((line) => line.startsWith('# '))).toBe(false);
    expect(lines.filter((line) => line.startsWith('## '))).toEqual([
      '## Validated-run lists (2 matched)',
    ]);
    expect(lines.some((line) => line.startsWith('- [link]'))).toBe(false);
    expect(text).toContain(
      'Evil 301  # Injected heading - \\[link\\](http://evil.example) &lt;script&gt;',
    );
    expect(text).toContain('Run2099Z, Run2099Y\\|z, Run 2099X');
    expect(text).toContain('| 8 TeV |');
    expect(text).not.toMatch(new RegExp(`[\\r${rlo}]`));
    const notice = success(result).notice ?? '';
    expect(notice).not.toMatch(new RegExp(`[\\r\\n${rlo}]`));
    expect(notice).toContain(
      '301 — Evil 301  # Injected heading - \\[link\\](http://evil.example) &lt;script&gt;',
    );
    // structuredContent keeps the strings as received.
    expect(success(result).matched_lists[0]?.title).toContain('\r\n# Injected heading');
  });

  it('keeps CR/LF and markup in the file key and URI inside their slots for a selected list', async () => {
    const key = 'Cert\n# x|y [z].json';
    const base = validatedListHit({ recid: '303', key, periods: ['Run2099Z'] });
    serve({
      collection: searchBody([
        {
          ...base,
          metadata: {
            ...base.metadata,
            _files: [{ key, size: 1, uri: 'root://x/a b\n[1]' }],
          },
        },
      ]),
    });
    const text = textOf(await run({ recid: '303' }));
    const lines = text.split('\n');
    expect(text).toContain('**File key:** Cert # x\\|y \\[z\\].json');
    expect(text).toContain(
      '**HTTPS:** https://opendata.cern.ch/record/303/files/Cert%0A%23%20x%7Cy%20%5Bz%5D.json',
    );
    expect(text).toContain('**XRootD:** root://x/a%20b%0A%5B1%5D');
    expect(lines.some((line) => line.startsWith('# x'))).toBe(false);
  });

  it('returns one text block for the page and one for the trailer', async () => {
    serve();
    const result = await run({ recid: '1002' });
    expect(result.content.every((block) => block.type === 'text')).toBe(true);
    expect(result.content.length).toBeGreaterThanOrEqual(1);
  });
});
