/**
 * @fileoverview cern-opendata://record/{recid} — one record's metadata, license
 * and citation, in the Record shape `cern_opendata_get_records` returns per
 * entry (which covers the same data for tool-only clients).
 * @module mcp-server/resources/definitions/record.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { RecordSchema } from '@/mcp-server/record-schema.js';
import { recidInput } from '@/mcp-server/tools/inputs.js';
import { getCernOpenDataService } from '@/services/cern-opendata/cern-opendata-service.js';
import { toRecord } from '@/services/cern-opendata/normalize.js';

export const recordResource = resource('cern-opendata://record/{recid}', {
  name: 'cern-opendata-record',
  title: 'CERN Open Data record',
  description:
    'One CERN Open Data Portal record by recid with metadata, license and citation. Includes any production steps, cross section, inline variable dictionary, physics category, pile-up and LHCb run conditions. Use cern_opendata_get_records with variable_query for linked dictionaries or include_scripts for inline configurations and cern_opendata_list_files for file lists.',
  mimeType: 'application/json',
  params: z.object({
    recid: recidInput().describe(
      'Record id: up to 12 digits (6004), optionally after a lowercase experiment prefix (atlas-160006). cern_opendata_search_records and cern_opendata_get_records return it.',
    ),
  }),
  output: RecordSchema,
  cacheHint: { ttlMs: 900_000, cacheScope: 'public' },
  errors: [
    {
      reason: 'record_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No record has this recid.',
      recovery:
        "Call cern_opendata_search_records to find the record's recid, then read this resource or call cern_opendata_get_records with it.",
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The portal answered 429, a rate limit prevented a timely start, or the wait for a request slot expired. data.retryAfter is set.',
      recovery:
        'Wait the retryAfter seconds given in this error (the portal allows 60 requests a minute per IP), then read cern-opendata://record/{recid} again.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unreadable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The portal answered with a body the server could not read: not JSON, missing the expected envelope, or over the byte ceiling (then data.retryable is false). Also raised when a search answers 404.',
      recovery:
        'Read cern-opendata://record/{recid} again in a minute; if it repeats, the portal is serving an error page or an oversized response, so read the same data on https://opendata.cern.ch instead.',
      thrownBy: 'service',
    },
  ],

  async handler(params, ctx) {
    const { recid } = params;
    const service = getCernOpenDataService();
    const { matches } = await service.lookup(
      [{ input: recid, kind: 'recid', value: recid }],
      service.startBudget(),
      ctx,
    );
    const match = matches[0];
    if (!match) {
      throw ctx.fail('record_not_found', `No record has recid ${recid}.`, { recid });
    }
    return toRecord(match.hit, [recid]);
  },
});
