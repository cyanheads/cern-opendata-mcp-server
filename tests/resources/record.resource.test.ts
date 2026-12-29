/**
 * @fileoverview Tests for the cern-opendata://record/{recid} resource: its
 * registration, params, the Record shape it returns (the same data as
 * cern_opendata_get_records), the declared errors, and the lookup it sends.
 * @module tests/resources/record.resource.test
 */

import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allResourceDefinitions } from '@/mcp-server/resources/definitions/index.js';
import { recordResource } from '@/mcp-server/resources/definitions/record.resource.js';
import { getRecords } from '@/mcp-server/tools/definitions/get-records.tool.js';
import type { RawHit } from '@/services/cern-opendata/types.js';
import {
  disposeInstalledService,
  failureOf,
  installService,
  settle,
} from '../fixtures/cern-opendata-harness.js';
import {
  collisionDatasetHit,
  HTML_ERROR_PAGE,
  hit,
  jsonResponse,
  licensedDatasetHit,
  PORTAL_CREATED,
  PORTAL_UPDATED,
  portalRoute,
  prefixedCmsHit,
  SYNTAX_ERROR_BODY,
  searchBody,
  sparseHit,
  stampedHit,
} from '../fixtures/cern-opendata-upstream.js';
import {
  lhcbHit28004,
  pileupHit67817,
  unitsHit84000,
  variablesHit12220,
} from '../fixtures/record-metadata-upstream.js';

const searchRoute = (respond: Parameters<typeof portalRoute>[1]) =>
  portalRoute('/api/records/', respond);

const servePool = (pool: readonly RawHit[]) =>
  installService([searchRoute(() => jsonResponse(searchBody(pool)))]);

const ctxFor = (recid: string) =>
  createMockContext({
    errors: recordResource.errors,
    uri: new URL(`cern-opendata://record/${recid}`),
  });

function paramsFor(recid: string) {
  if (!recordResource.params) throw new Error('The resource declares no params.');
  return recordResource.params.parse({ recid });
}

const read = async (recid: string) => await recordResource.handler(paramsFor(recid), ctxFor(recid));

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  disposeInstalledService();
});

describe('cern-opendata://record/{recid} registration', () => {
  it('distinguishes inline variables from the linked dictionary lookup', async () => {
    const json = '/eos/opendata/cms/dataset-semantics/NanoAOD/30522/DoubleMuon_doc.json';
    const { http } = servePool([
      hit('30522', { recid: '30522', dataset_semantics_files: { json } }),
    ]);
    const record = await read('30522');
    expect(record.dataset_semantics?.json_url).toBe(`https://opendata.cern.ch${json}`);
    expect(record.variables).toBeUndefined();
    expect(http.calls).toHaveLength(1);
    expect(recordResource.description).toContain('inline variable dictionary');
    expect(recordResource.description).toContain('variable_query');
  });

  it('is registered as a JSON resource with a public 15-minute cache hint and no listing', () => {
    expect(allResourceDefinitions).toContain(recordResource);
    expect(recordResource.name).toBe('cern-opendata-record');
    expect(recordResource.mimeType).toBe('application/json');
    expect(recordResource.cacheHint).toEqual({ ttlMs: 900_000, cacheScope: 'public' });
    expect(recordResource.list).toBeUndefined();
  });

  it('declares record_not_found plus the two shared errors, recoveries naming the resource read', () => {
    const byReason = Object.fromEntries(
      (recordResource.errors ?? []).map((entry) => [entry.reason, entry]),
    );
    expect(Object.keys(byReason)).toEqual([
      'record_not_found',
      'rate_limited',
      'upstream_unreadable',
    ]);
    expect(byReason.record_not_found?.code).toBe(JsonRpcErrorCode.NotFound);
    expect(byReason.record_not_found?.recovery).toBe(
      "Call cern_opendata_search_records to find the record's recid, then read this resource or call cern_opendata_get_records with it.",
    );
    expect(byReason.rate_limited).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      retryable: true,
      thrownBy: 'service',
    });
    expect(byReason.rate_limited?.recovery).toContain(
      'then read cern-opendata://record/{recid} again',
    );
    expect(byReason.upstream_unreadable).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
    });
    expect(byReason.upstream_unreadable?.recovery).toContain(
      'Read cern-opendata://record/{recid} again in a minute',
    );
  });
});

it('serves the published entry count in the record JSON independently of event counts', async () => {
  servePool([
    hit('atlas-160006', {
      recid: 'atlas-160006',
      distribution: { number_entries: 10_955_247_202 },
    }),
  ]);
  const record = await read('atlas-160006');
  expect(record.distribution).toEqual({ formats: [], number_entries: 10_955_247_202 });
  expect(recordResource.output?.parse(record).distribution).toEqual(record.distribution);
});

describe('cern-opendata://record/{recid} params', () => {
  it.each([
    ['6004', '6004'],
    ['1', '1'],
    ['0123', '123'],
    ['123456789012', '123456789012'],
    ['0123456789012', '123456789012'],
    [' 6004 ', '6004'],
    ['recid:6004', '6004'],
    ['atlas-160006', 'atlas-160006'],
    ['ATLAS-160006', 'atlas-160006'],
    ['recid:atlas-160006', 'atlas-160006'],
    ['https://opendata.cern.ch/record/atlas-160006', 'atlas-160006'],
    ['http://opendata.cern.ch/api/records/atlas-160006/files', 'atlas-160006'],
    ['atlas-0160006', 'atlas-160006'],
    ['atlas%E2%80%93160006', 'atlas-160006'],
    ['cms%e2%88%9206004', 'cms-6004'],
    ['cms-93956', 'cms-93956'],
  ])('reduces %j to %j, as the tools do', (raw, recid) => {
    expect(paramsFor(raw)).toEqual({ recid });
  });

  it.each([
    [''],
    ['0'],
    ['abc'],
    ['60o4'],
    ['-1'],
    ['12.5'],
    ['recid:'],
    ['atlas-'],
    ['atlas-0'],
    ['atlas_160006'],
    ['atlas%E2%80%96160006'],
    ['atlas%2F160006'],
    ['atlas%25E2%2580%2593160006'],
    ['atlas-160006x'],
    ['abcdefghijklmnopq-160006'],
  ])('rejects %j with the recid grammar', (recid) => {
    const result = recordResource.params?.safeParse({ recid });
    expect(result?.success).toBe(false);
    expect(result?.error?.issues[0]?.message).toBe(
      'A recid is 1-12 digits (6004), optionally after an experiment prefix (atlas-160006).',
    );
  });

  it.each([['1234567890123'], ['7'.repeat(1_000_000)], ['atlas-1234567890123']])(
    'rejects a recid of 13 digits or more without echoing it (%#)',
    (recid) => {
      const result = recordResource.params?.safeParse({ recid });
      expect(result?.success).toBe(false);
      expect(JSON.stringify(result?.error?.issues)).not.toContain(recid.slice(0, 13));
    },
  );
});

describe('cern-opendata://record/{recid} read', () => {
  it('returns the Record shape, with license and citation, from one lookup search', async () => {
    const { http } = servePool([collisionDatasetHit]);
    const record = await read('6004');
    expect(record).toEqual(expect.schemaMatching(recordResource.output as never));
    expect(record).toMatchObject({
      id: '6004',
      kind: 'record',
      recid: '6004',
      matched_inputs: ['6004'],
      title: '/DoubleMuParked/Run2012B-22Jan2013-v1/AOD',
      license: { id: 'CC0-1.0', basis: 'cern_terms_default' },
      citation: { doi: '10.7483/OPENDATA.CMS.YLIC.86ZZ' },
      portal_url: 'https://opendata.cern.ch/record/6004',
    });
    expect(http.calls).toHaveLength(1);
    const params = new URL(http.calls[0]?.request.url ?? '').searchParams;
    expect(params.get('q')).toBe('recid:(6004)');
    expect(params.get('size')).toBe('100');
    expect(params.get('skip_files')).toBe('1');
    expect(params.get('ondemand')).toBe('true');
  });

  it('reports the recid without leading zeros in matched_inputs', async () => {
    const { http } = servePool([collisionDatasetHit]);
    const record = await read('06004');
    expect(record).toMatchObject({ recid: '6004', matched_inputs: ['6004'] });
    expect(new URL(http.calls[0]?.request.url ?? '').searchParams.get('q')).toBe('recid:(6004)');
  });

  it('resolves a pasted resource ID and preserves original spellings on a batch lookup', async () => {
    servePool([collisionDatasetHit, prefixedCmsHit]);
    expect((await read('CMS–93956')).recid).toBe('cms-93956');
    const path = '/DoubleMuParked/Run2012B–22Jan2013–v1/AOD';
    const result = await runToolContract(getRecords, { ids: [path, 'CMS–93956', 'CMS-93956'] });
    expect(result.structuredContent).toMatchObject({
      records: [
        { recid: '6004', matched_inputs: [path] },
        { recid: 'cms-93956', matched_inputs: ['CMS–93956', 'CMS-93956'] },
      ],
      missing: [],
    });
    expect(result.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(path) })]),
    );
  });

  it('reads a prefixed recid, lowercased, from one lookup search', async () => {
    const { http } = servePool([prefixedCmsHit]);
    const record = await read('CMS-93956');
    expect(record).toEqual(expect.schemaMatching(recordResource.output as never));
    expect(record).toMatchObject({
      id: 'cms-93956',
      recid: 'cms-93956',
      matched_inputs: ['cms-93956'],
      portal_url: 'https://opendata.cern.ch/record/cms-93956',
    });
    expect(http.calls).toHaveLength(1);
    expect(new URL(http.calls[0]?.request.url ?? '').searchParams.get('q')).toBe(
      'recid:(cms-93956)',
    );
  });

  it('resolves a matching experiment alias and rejects the same number under another prefix', async () => {
    servePool([collisionDatasetHit]);
    expect(await read('cms-6004')).toMatchObject({
      id: '6004',
      recid: '6004',
      matched_inputs: ['cms-6004'],
      portal_url: 'https://opendata.cern.ch/record/6004',
    });
    await expect(read('atlas-6004')).rejects.toMatchObject({
      data: { reason: 'record_not_found', recid: 'atlas-6004' },
    });
  });

  it('prefers a canonical prefixed recid over a numeric hit from the same experiment', async () => {
    servePool([collisionDatasetHit, hit('cms-6004', { recid: 'cms-6004', experiment: ['CMS'] })]);
    expect((await read('cms-6004')).recid).toBe('cms-6004');
  });

  it('returns exactly what cern_opendata_get_records returns for the same recid', async () => {
    servePool([collisionDatasetHit, licensedDatasetHit, sparseHit, prefixedCmsHit]);
    for (const recid of ['6004', '30517', '1120', 'cms-93956']) {
      const fromResource = await read(recid);
      const viaTool = await runToolContract(getRecords, { ids: [recid] });
      const [fromTool] = (viaTool.structuredContent as { records: unknown[] }).records;
      expect(fromResource, recid).toEqual(fromTool);
    }
  });

  it('returns the variables, category, pile-up, keywords and LHCb fields the tool returns', async () => {
    servePool([variablesHit12220, unitsHit84000, pileupHit67817, lhcbHit28004]);
    const expected = {
      '12220': ['variables', 'keywords'],
      '84000': ['variables', 'keywords'],
      '67817': ['category', 'pileup_html'],
      '28004': ['magnet_polarity', 'stripping'],
    };
    for (const [recid, keys] of Object.entries(expected)) {
      const fromResource = await read(recid);
      const viaTool = await runToolContract(getRecords, { ids: [recid] });
      const [fromTool] = (viaTool.structuredContent as { records: unknown[] }).records;
      expect(fromResource, recid).toEqual(fromTool);
      for (const key of keys) expect(fromResource, `${recid} ${key}`).toHaveProperty(key);
    }
    expect((await read('67817')).links).toContainEqual(
      expect.objectContaining({ source: 'pileup', recid: '30595' }),
    );
    expect(recordResource.output?.parse(await read('12220'))).toBeDefined();
  });

  it('shares the lookup cache with cern_opendata_get_records both ways, and a mutated read changes nothing later', async () => {
    const { http } = servePool([collisionDatasetHit, licensedDatasetHit]);
    const fromResource = await read('6004');
    const snapshot = JSON.stringify(fromResource);
    const viaTool = await runToolContract(getRecords, { ids: ['6004'] });
    expect((viaTool.structuredContent as { records: unknown[] }).records).toEqual([fromResource]);
    await runToolContract(getRecords, { ids: ['30517'] });
    expect((await read('30517')).id).toBe('30517');
    expect(http.calls).toHaveLength(2);
    (fromResource.experiment as string[]).push('ATLAS');
    fromResource.title = 'changed';
    fromResource.license.statement = 'changed';
    expect(JSON.stringify(await read('6004'))).toBe(snapshot);
    expect(http.calls).toHaveLength(2);
  });

  it('keeps a sparse record sparse', async () => {
    servePool([sparseHit]);
    const record = await read('1120');
    expect(record).not.toHaveProperty('citation');
    expect(record).not.toHaveProperty('doi');
    expect(record.license.basis).toBe('not_stated');
    expect(record).toEqual(expect.schemaMatching(recordResource.output as never));
  });

  it('picks the hit whose recid matches when the portal returns several', async () => {
    servePool([licensedDatasetHit, collisionDatasetHit]);
    expect((await read('6004')).id).toBe('6004');
  });

  it('keeps structuredContent strings as received', async () => {
    servePool([
      {
        id: 77,
        metadata: { recid: '77', title: 'A &amp; B <i>x</i>', type: { primary: 'Software' } },
      },
    ]);
    expect((await read('77')).title).toBe('A &amp; B <i>x</i>');
  });
});

describe('cern-opendata://record/{recid} created and updated', () => {
  it('returns both unchanged, as cern_opendata_get_records does, from the portal and from the cache', async () => {
    const { http } = servePool([stampedHit(collisionDatasetHit), stampedHit(prefixedCmsHit)]);
    for (const recid of ['6004', 'cms-93956']) {
      const fromResource = await read(recid);
      expect(fromResource, recid).toMatchObject({
        created: PORTAL_CREATED,
        updated: PORTAL_UPDATED,
      });
      expect(fromResource).toEqual(expect.schemaMatching(recordResource.output as never));
      const viaTool = await runToolContract(getRecords, { ids: [recid] });
      const [fromTool] = (viaTool.structuredContent as { records: unknown[] }).records;
      expect(fromTool, recid).toEqual(fromResource);
    }
    expect(http.calls).toHaveLength(2);
  });

  it('omits both from a record that carries none', async () => {
    servePool([collisionDatasetHit]);
    const record = await read('6004');
    expect(record).not.toHaveProperty('created');
    expect(record).not.toHaveProperty('updated');
  });
});

describe('cern-opendata://record/{recid} errors', () => {
  it('record_not_found: no hit for the recid is a NotFound carrying the recid', async () => {
    servePool([]);
    const error = await read('999999').catch((e: McpError) => e);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'No record has recid 999999.',
      data: { reason: 'record_not_found', recid: '999999' },
    });
  });

  it('record_not_found: hits for other recids do not satisfy the read', async () => {
    servePool([collisionDatasetHit, licensedDatasetHit]);
    const error = await read('555').catch((e: McpError) => e);
    expect(error).toMatchObject({ data: { reason: 'record_not_found', recid: '555' } });
  });

  it('record_not_found: a documentation page is not a record', async () => {
    servePool([
      {
        id: 'a-doc',
        metadata: { slug: 'a-doc', title: 'Doc', type: { primary: 'Documentation' } },
      },
    ]);
    const error = await read('1').catch((e: McpError) => e);
    expect(error).toMatchObject({ data: { reason: 'record_not_found' } });
  });

  it('rate_limited: a 429 carries retryAfter', async () => {
    installService([
      searchRoute(() => new Response('', { status: 429, headers: { 'retry-after': '60' } })),
    ]);
    const failure = failureOf(await settle(() => read('6004')));
    expect(failure.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(failure.data).toMatchObject({ reason: 'rate_limited', retryAfter: 60 });
  });

  it('upstream_unreadable: an HTML body on a 200', async () => {
    installService([searchRoute(() => new Response(HTML_ERROR_PAGE, { status: 200 }))]);
    const failure = failureOf(await settle(() => read('6004')));
    expect(failure.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(failure.data).toMatchObject({ reason: 'upstream_unreadable' });
  });

  it('a 5xx fails as ServiceUnavailable after the retries', async () => {
    const { http } = installService([searchRoute(() => new Response('down', { status: 502 }))]);
    const failure = failureOf(await settle(() => read('6004')));
    expect(failure.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(http.calls).toHaveLength(3);
  });

  it('a 400 on the lookup the server built is an internal error', async () => {
    installService([searchRoute(() => jsonResponse(SYNTAX_ERROR_BODY, { status: 400 }))]);
    const failure = failureOf(await settle(() => read('6004')));
    expect(failure.code).toBe(JsonRpcErrorCode.InternalError);
  });

  it('a cancelled read fails without a request', async () => {
    const { http } = servePool([collisionDatasetHit]);
    const controller = new AbortController();
    controller.abort(new Error('client left'));
    const ctx = createMockContext({
      errors: recordResource.errors,
      signal: controller.signal,
    });
    const settled = await settle(async () => await recordResource.handler(paramsFor('6004'), ctx));
    expect(settled.ok).toBe(false);
    expect(http.calls).toHaveLength(0);
  });
});
