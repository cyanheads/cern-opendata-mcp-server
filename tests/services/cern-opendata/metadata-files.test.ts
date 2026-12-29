/**
 * @fileoverview Portal file reads shared by luminosity and variable lookups.
 * @module tests/services/cern-opendata/metadata-files.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeClock, makeService, settle } from '../../fixtures/cern-opendata-harness.js';
import { portalRoute } from '../../fixtures/cern-opendata-upstream.js';

const path = '/eos/opendata/cms/dataset-semantics/NanoAOD/30522/DoubleMuon_doc.json';
const url = `https://opendata.cern.ch${path}`;
const dictionary = JSON.stringify({ trees: { Events: { branches: { run: { name: 'run' } } } } });
const table = `| run:fill | time | nls | ncms | delivered(/fb) | recorded(/fb) |
| 273158:4915 | 05/11/16 20:42:35 | 1283 | 1279 | 0.054088333 | 0.050641511 |
#Summary:
| nfill | nrun | nls | ncms | totdelivered(/fb) | totrecorded(/fb) |
| 1 | 1 | 1283 | 1279 | 0.054088333 | 0.050641511 |`;

afterEach(() => {
  vi.useRealTimers();
});

describe('published metadata files', () => {
  it.each([
    'https://example.org/eos/opendata/cms/doc.json',
    'https://opendata.cern.ch.example.org/eos/opendata/doc.json',
    'https://opendata.cern.ch/eos/opendata2/doc.json',
    'https://opendata.cern.ch/eos/opendata/../other/doc.json',
    'https://opendata.cern.ch/eos/opendata/%2E%2e/other/doc.json',
    'https://opendata.cern.ch/eos/opendata/a%2f..%2f..%2fother/doc.json',
    'https://opendata.cern.ch/eos/opendata/%252e%252e/doc.json',
    'https://opendata.cern.ch/eos/opendata/a\\..\\..\\other/doc.json',
    `${url}?q=x`,
    `${url}#section`,
  ])('does not send a request for %s', async (unsafe) => {
    const { service, http, ctx } = makeService([]);
    await expect(
      service.getVariableDictionary(unsafe, service.startBudget(), ctx),
    ).rejects.toMatchObject({ data: { reason: 'upstream_unreadable', retryable: false } });
    expect(http.calls).toHaveLength(0);
    service.dispose();
  });

  it('reuses a parsed table and re-reads it at expiry', async () => {
    const clock = fakeClock();
    const { service, http, ctx } = makeService(
      [portalRoute('/record/1059/files/2016lumi.txt', () => new Response(table))],
      { now: clock.now },
    );
    const load = () =>
      service.getLuminosityTable('1059', '2016lumi.txt', service.startBudget(), ctx);
    const [first, second] = await Promise.all([load(), load()]);
    expect(first.rows.get(273158)?.nls).toBe(1283);
    expect(second.rows.get(273158)?.recorded).toBe(50641511);
    await load();
    expect(http.calls).toHaveLength(1);
    clock.advance(15 * 60_000);
    await load();
    expect(http.calls).toHaveLength(2);
    service.dispose();
  });

  it('keeps an octet-stream JSON read alive when the first reader cancels', async () => {
    const { service, http, ctx } = makeService([
      portalRoute(
        path,
        () => new Response(dictionary, { headers: { 'content-type': 'application/octet-stream' } }),
      ),
    ]);
    const owner = new AbortController();
    const first = service.getVariableDictionary(
      url,
      service.startBudget(),
      createMockContext({ signal: owner.signal }),
    );
    const second = service.getVariableDictionary(url, service.startBudget(), ctx);
    owner.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const value = await second;
    expect(value.variables).toEqual([{ variable: 'run', tree: 'Events' }]);
    await service.getVariableDictionary(url, service.startBudget(), ctx);
    expect(http.calls).toHaveLength(1);
    service.dispose();
  });

  it('keeps slots for certification reads while distinct table downloads stall', async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<Response>();
    const { service, http, ctx } = makeService([
      portalRoute('/record/1000/files/cert.txt', () => Response.json({ '136035': [[1, 3]] })),
      portalRoute(/^\/record\/1059\/files\//, () => slow.promise),
    ]);
    const controller = new AbortController();
    const reader = createMockContext({ signal: controller.signal });
    const pending = Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        service.getLuminosityTable('1059', `table${i}.txt`, service.startBudget(), reader),
      ),
    );
    await vi.advanceTimersByTimeAsync(1);
    const starts = http.calls.length;
    const outcome = await settle(
      () => service.getRunList('1000', 'cert.txt', service.startBudget(), ctx),
      20_001,
    );
    controller.abort();
    slow.resolve(new Response(table));
    await pending;
    service.dispose();
    expect(outcome).toEqual({ ok: true, value: { '136035': [[1, 3]] } });
    expect(starts).toBe(2);
  });

  it('does not start a read after the caller budget expires', async () => {
    const { service, http, ctx } = makeService([]);
    await expect(
      service.getVariableDictionary(url, { deadlineAt: Date.now() }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'call_budget_exhausted' } });
    expect(http.calls).toHaveLength(0);
    service.dispose();
  });

  it('lets a later reader reach its deadline without aborting a shared request', async () => {
    vi.useFakeTimers();
    const reply = Promise.withResolvers<Response>();
    const { service, http, ctx } = makeService([portalRoute(path, () => reply.promise)]);
    const first = service.getVariableDictionary(url, service.startBudget(), ctx);
    const result = await settle(
      () => service.getVariableDictionary(url, { deadlineAt: Date.now() + 10 }, ctx),
      20,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { data: { reason: 'retry_deadline_exceeded' } },
    });
    reply.resolve(new Response(dictionary));
    expect((await first).variables[0]?.variable).toBe('run');
    expect(http.calls).toHaveLength(1);
    service.dispose();
  });

  it.each([302, 404, 429, 200])(
    'never caches a failed dictionary read (HTTP %i)',
    async (status) => {
      vi.useFakeTimers();
      let healthy = false;
      const { service, http, ctx } = makeService([
        portalRoute(path, () =>
          healthy
            ? new Response(dictionary)
            : new Response('{}', { status, headers: { location: 'https://example.org/' } }),
        ),
      ]);
      const load = () => service.getVariableDictionary(url, service.startBudget(), ctx);
      const outcome = await settle(load);
      expect(outcome.ok).toBe(false);
      expect(http.calls.every((call) => call.request.url === url)).toBe(true);
      if (status === 302 || status === 404 || status === 429) expect(http.calls).toHaveLength(1);
      healthy = true;
      expect((await load()).variables[0]?.variable).toBe('run');
      service.dispose();
    },
  );
});
