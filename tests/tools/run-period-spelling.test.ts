/**
 * @fileoverview Run-period punctuation through the portal collection and list file.
 * @module tests/tools/run-period-spelling.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it } from 'vitest';
import { getValidatedRuns } from '@/mcp-server/tools/definitions/get-validated-runs.tool.js';
import {
  disposeInstalledService,
  errorOf,
  installService,
  textOf,
} from '../fixtures/cern-opendata-harness.js';
import {
  jsonResponse,
  portalRoute,
  RUN_LIST_BODY,
  validatedRunsSearchBody,
} from '../fixtures/cern-opendata-upstream.js';

afterEach(() => disposeInstalledService());

it.each(['Run_2012-B', 'Run–2012B', 'run−2012_b'])(
  'selects the canonical list for %s',
  async (run_period) => {
    installService([
      portalRoute('/api/records/', () => jsonResponse(validatedRunsSearchBody())),
      portalRoute(/^\/record\/1002\/files\//, () => jsonResponse(RUN_LIST_BODY)),
      portalRoute(/^\/record\/1054\/files\//, () => new Response(null, { status: 404 })),
    ]);
    const result = await runToolContract(getValidatedRuns, { run_period });
    expect(result.structuredContent).toMatchObject({ list: { recid: '1002' } });
    expect(textOf(result, 1)).toContain('Run period Run2012B selected list 1002');
  },
);

it('keeps the unmatched run selector in the error', async () => {
  installService([portalRoute('/api/records/', () => jsonResponse(validatedRunsSearchBody()))]);
  const result = await runToolContract(getValidatedRuns, { run_period: 'Run–2012X' });
  expect(errorOf(result).data).toMatchObject({
    reason: 'no_validated_runs',
    run_period: 'Run–2012X',
  });
  expect(textOf(result)).toContain('Run–2012X');
});
