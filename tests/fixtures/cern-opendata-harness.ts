/**
 * @fileoverview Test harness for `CernOpenDataService`: a controllable clock, a
 * service wired to a strict fetch fake, and a helper that drives a call through
 * the retry ladder under fake timers. No live network.
 * @module tests/fixtures/cern-opendata-harness
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  type FetchMockHarness,
  type FetchMockRoute,
  type runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { vi } from 'vitest';
import {
  CernOpenDataService,
  type CernOpenDataServiceOptions,
  getCernOpenDataService,
  initCernOpenDataService,
} from '@/services/cern-opendata/cern-opendata-service.js';

/** A manual clock plus a `sleep` seam that advances it and records every wait. */
export function fakeClock(start = Date.UTC(2026, 9, 1, 12, 0, 0)) {
  let current = start;
  const sleeps: number[] = [];
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
    sleeps,
    sleep: (ms: number) => {
      sleeps.push(ms);
      current += ms;
      return Promise.resolve();
    },
  };
}

export interface ServiceHarness {
  ctx: Context;
  http: FetchMockHarness;
  service: CernOpenDataService;
}

/** A service reading from a fetch fake that serves exactly `routes`. */
export function makeService(
  routes: readonly FetchMockRoute[],
  options: CernOpenDataServiceOptions = {},
  ctx: Context = createMockContext(),
): ServiceHarness {
  const http = createFetchMock(routes);
  const service = new CernOpenDataService({ fetch: http.fetch, ...options });
  return { service, http, ctx };
}

/** The outcome of a call driven by {@link settle}. */
export type Settled<T> = { ok: true; value: T } | { error: unknown; ok: false };

/**
 * Start `run`, advance fake timers past every retry backoff, and report how it
 * ended. Requires `vi.useFakeTimers()`; the call is never left unawaited, so a
 * rejection cannot surface as an unhandled one.
 */
export async function settle<T>(run: () => Promise<T>, advanceMs = 120_000): Promise<Settled<T>> {
  const outcome = run().then(
    (value): Settled<T> => ({ ok: true, value }),
    (error: unknown): Settled<T> => ({ ok: false, error }),
  );
  await vi.advanceTimersByTimeAsync(advanceMs);
  return outcome;
}

/** The `McpError` a settled call failed with. */
export function failureOf<T>(settled: Settled<T>): McpError {
  if (settled.ok) throw new Error('Expected the call to fail.');
  if (!(settled.error instanceof McpError)) throw settled.error;
  return settled.error;
}

/** The request URLs a fetch fake saw, in order. */
export function requestedUrls(http: FetchMockHarness): URL[] {
  return http.calls.map((call) => new URL(call.request.url));
}

/**
 * Initialize the process-wide service (the one tool and resource handlers read)
 * on a strict fetch fake serving exactly `routes`. Pair with
 * {@link disposeInstalledService} in `afterEach`.
 */
export function installService(
  routes: readonly FetchMockRoute[],
  options: CernOpenDataServiceOptions = {},
): { http: FetchMockHarness; service: CernOpenDataService } {
  const http = createFetchMock(routes);
  initCernOpenDataService({ fetch: http.fetch, ...options });
  const service = getCernOpenDataService();
  installed.add(service);
  return { http, service };
}

const installed = new Set<CernOpenDataService>();

/** Dispose every service {@link installService} created; safe when none was. */
export function disposeInstalledService(): void {
  for (const service of installed) service.dispose();
  installed.clear();
}

/** A tool result as `runToolContract` returns it. */
export type ContractResult = Awaited<ReturnType<typeof runToolContract>>;

/** The text of the result's first content block. */
export function textOf(result: ContractResult, block = 0): string {
  const content = result.content[block];
  if (content?.type !== 'text') throw new Error(`Expected a text block at ${block}.`);
  return content.text;
}

/** `structuredContent` of a successful result, typed by the caller. */
export function dataOf<T>(result: ContractResult): T {
  if (result.isError) throw new Error(`Expected success, got: ${textOf(result)}`);
  return result.structuredContent as T;
}

/** The `{ code, message, data }` error of a failed result. */
export function errorOf(result: ContractResult): {
  code: number;
  data?: Record<string, unknown>;
  message: string;
} {
  if (!result.isError) throw new Error('Expected the tool call to fail.');
  const error = (result.structuredContent as { error?: ReturnType<typeof errorOf> }).error;
  if (!error) throw new Error('A failed result carries no structuredContent.error.');
  return error;
}

/** One body chunk a {@link trickleFetch} response delivers, `atMs` after its request. */
export interface TimedChunk {
  atMs: number;
  bytes: Uint8Array;
}

/**
 * How one request of a {@link trickleFetch} is answered: a ready response, no
 * headers at all (`'hang'`), or headers and a trickled body.
 */
export type TricklePlan =
  | Response
  | 'hang'
  | { chunks: readonly TimedChunk[]; declared?: number; end?: boolean; status?: number };

/**
 * A fetch fake for fake timers. `plan` answers each request by its 0-based
 * index and URL: a ready `Response`; `'hang'`, headers that never arrive; or
 * headers at once (`content-length` set to `declared` when given) and a body
 * fed chunk by chunk on the timer clock, closed after the last chunk when
 * `end` is set. Aborting the request signal rejects a hanging request and
 * errors a body, as a real transfer does. `startedAt` holds each request's
 * clock time.
 */
export function trickleFetch(plan: (request: number, url: string) => TricklePlan) {
  const startedAt: number[] = [];
  const fetch = vi.fn((url: unknown, init?: RequestInit) => {
    startedAt.push(Date.now());
    const answer = plan(startedAt.length - 1, String(url));
    if (answer instanceof Response) return Promise.resolve(answer);
    if (answer === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }
    const timers: ReturnType<typeof setTimeout>[] = [];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const { atMs, bytes } of answer.chunks) {
          timers.push(setTimeout(() => controller.enqueue(bytes), atMs));
        }
        if (answer.end) {
          timers.push(setTimeout(() => controller.close(), answer.chunks.at(-1)?.atMs ?? 0));
        }
        init?.signal?.addEventListener(
          'abort',
          () => {
            for (const timer of timers) clearTimeout(timer);
            controller.error(init.signal?.reason);
          },
          { once: true },
        );
      },
    });
    const headers = new Headers();
    if (answer.declared !== undefined) headers.set('content-length', String(answer.declared));
    return Promise.resolve(new Response(body, { status: answer.status ?? 200, headers }));
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, mock: fetch, startedAt };
}

/** `bytes` cut into `count` chunks, the first `firstMs` after the request and then one every `everyMs`. */
export function chunked(
  bytes: Uint8Array,
  count: number,
  firstMs: number,
  everyMs: number,
): TimedChunk[] {
  const size = Math.ceil(bytes.byteLength / count);
  return Array.from({ length: count }, (_, i) => ({
    atMs: firstMs + i * everyMs,
    bytes: bytes.subarray(i * size, (i + 1) * size),
  }));
}

/** A body's UTF-8 bytes: `JSON.stringify(value)`, or filler `a`s when given a byte count. */
export function bodyBytes(value: unknown): Uint8Array {
  return typeof value === 'number'
    ? new Uint8Array(value).fill(97)
    : new TextEncoder().encode(JSON.stringify(value));
}

/**
 * `received` filler bytes in 49 chunks a second apart from 1 s, never ending:
 * the call's 50 s deadline lands 1 s after the last, inside the 10 s stall bound.
 */
export const arriving = (received: number, declared?: number): TricklePlan => ({
  chunks: chunked(bodyBytes(received), 49, 1_000, 1_000),
  ...(declared === undefined ? {} : { declared }),
});

/** The message a request gives when the call's budget runs out before its answer starts. */
export const DEADLINE_MESSAGE =
  "CERN Open Data did not answer within this call's 50 s budget; call again in a minute.";
