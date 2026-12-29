/**
 * @fileoverview CERN Open Data Portal client: a paced, retried, deadline-bound
 * plain-fetch boundary with a per-route status accept-list, byte ceiling and
 * attempt cap, plus the record, index, doc, manifest and validated-run-list
 * reads every tool builds on. One instance per process; caches live here.
 * @module services/cern-opendata/cern-opendata-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { z } from '@cyanheads/mcp-ts-core';
import {
  internalError,
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import {
  BoundedCache,
  createPacer,
  httpErrorFromResponse,
  type Pacer,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { type ClassifiedId, recidAlias } from './identifiers.js';
import { type LuminosityTable, parseLuminosityTable } from './luminosity-table.js';
import {
  definedOnly,
  pathSegment,
  recordUrl,
  str,
  strList,
  toCompactIndex,
  toManifest,
  toRecordHead,
  toValidatedRunList,
} from './normalize.js';
import { noticeValue, PORTAL_ORIGIN } from './text.js';
import type {
  Budget,
  CompactManifest,
  IndexListing,
  IndexLookup,
  LookupMatch,
  RawFileIndex,
  RawHit,
  RawSearchResponse,
  RecordHead,
  ResponseTooLarge,
  RunList,
  SearchOutcome,
  SearchPage,
  SearchParams,
  SearchRejection,
  ValidatedRunList,
} from './types.js';
import { parseVariableDictionary, type VariableDictionary } from './variable-dictionary.js';

const MiB = 1024 * 1024;

/** One tool call's total upstream budget (Requirements: Deadline). */
const CALL_BUDGET_MS = 50_000;
/** Longest a request may wait in the pacer queue before shedding. */
const MAX_QUEUE_WAIT_MS = 20_000;
/**
 * Longest one attempt may wait for response headers on every route but the
 * record GET, leaving room for a retry after a slow first byte. Once headers
 * arrive, the body runs to the call's deadline.
 */
const HEADERS_TIMEOUT_MS = 30_000;
/**
 * Longest a body on those routes may go without a byte before the attempt is
 * cut and retried as a stall. Portal pages arrive in chunks at most about a
 * second apart, even at a few hundred KB/s.
 */
const BODY_STALL_MS = 10_000;
/** `retry-after` default for a 429 that omits it (the portal's window is a minute). */
const DEFAULT_RETRY_AFTER_S = 60;
/** The portal's rate-limit window: 60 requests per client IP per minute. */
const RATE_WINDOW_MS = 60_000;
const CACHE_TTL_MS = 15 * 60_000;
const VALIDATED_RUNS_COLLECTION = 'CMS-Validated-Runs';
const SERVICE_LABEL = 'CERN Open Data';

/**
 * The upstream routes, each with its own byte ceiling and accepted statuses.
 * Only search reads a 400 as a result; a search 404 is accepted so it can be
 * reported as an unreadable portal answer, not as a missing record. Every
 * route but the record GET cuts an attempt whose headers take 30 s or whose
 * body stalls for 10 s; a body that keeps arriving runs to the call's
 * deadline, since a retry restarts a download of the same size and cutting a
 * slow transfer turns a late success into a certain failure (Decision 45). A
 * record GET attempt is cut only at the deadline.
 */
type Route = 'search' | 'record' | 'index' | 'doc' | 'file';

const TIMED = { headersTimeoutMs: HEADERS_TIMEOUT_MS, stallMs: BODY_STALL_MS } as const;

const ROUTES: Record<
  Route,
  { accept: ReadonlySet<number>; headersTimeoutMs?: number; limitBytes: number; stallMs?: number }
> = {
  search: { accept: new Set([200, 400, 404, 429]), limitBytes: 64 * MiB, ...TIMED },
  record: { accept: new Set([200, 404, 429]), limitBytes: 32 * MiB },
  index: { accept: new Set([200, 404, 429]), limitBytes: 8 * MiB, ...TIMED },
  doc: { accept: new Set([200, 404, 429]), limitBytes: 2 * MiB, ...TIMED },
  file: { accept: new Set([200, 404, 429]), limitBytes: 2 * MiB, ...TIMED },
};

/** What one boundary request yields: a parsed body, a 400 rejection, or a 404. */
type Fetched<T> =
  { status: 200; body: T } | { status: 400; rejection: SearchRejection } | { status: 404 };

type RequestSpec<T> = {
  /** Called with the status of every response, attempt by attempt. */
  onStatus?: (status: number) => void;
  operation: string;
  /** The recid a record GET reads, named in its deadline message. */
  recid?: string;
  route: Route;
  /**
   * Builds the error for a 200 body too large for the call (see
   * {@link ResponseTooLarge}); without it, that body fails as the deadline
   * expiry or the ceiling refusal it ended on.
   */
  tooLarge?: (response: ResponseTooLarge) => Error;
  url: string;
} & ({ parse: (json: unknown) => T | undefined } | { parseText: (text: string) => T | undefined });

/** A body one attempt is reading: the length the portal declared, if any, and what arrived. */
interface BodyRead {
  declaredBytes?: number;
  /** Set when the call's signal (its deadline or the caller's cancellation) cut the read. */
  interrupted?: true;
  receivedBytes: number;
}

/** The body-stall bound of one attempt: `cut` aborts the request once `ms` pass without a byte. */
interface Stall {
  cut: () => void;
  ms: number;
}

/** The latest attempt's 200 body, which `#request` reads once retries end. */
interface Reading {
  body: BodyRead | undefined;
}

/** Abortable sleep; resolves after `ms` or rejects with the signal's reason. */
export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

/** Constructor options — the test seams. Production uses the defaults. */
export interface CernOpenDataServiceOptions {
  /** Fetch implementation (tests pass `createFetchMock(routes).fetch`). */
  fetch?: typeof fetch;
  /**
   * Index-read LRUs, one entry per recid and key and one record head per
   * recid: entry count (default 16) and TTL (default 15 min).
   */
  indexCache?: { size?: number; ttlMs?: number };
  /** Validated-run collection TTL (default 15 min). */
  listCacheTtlMs?: number;
  /**
   * Lookup-hit LRU: the bytes it may charge (default 8 MiB: each hit's UTF-8
   * JSON length plus its keys') and its TTL (default 15 min).
   */
  lookupCache?: { maxBytes?: number; ttlMs?: number };
  /** Compact-manifest LRU: entry count (default 8) and TTL (default 15 min). */
  manifestCache?: { size?: number; ttlMs?: number };
  /** Clock in epoch ms (budget, header gate, caches). */
  now?: () => number;
  /** Sleep used by the header gate. */
  sleep?: Sleep;
  /** `User-Agent` sent on every request. */
  userAgent?: string;
}

const defaultSleep: Sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

/** A small TTL'd LRU keyed by string. */
class TtlLru<V> {
  readonly #entries = new Map<string, { expiresAt: number; value: V }>();

  constructor(
    private readonly size: number,
    private readonly ttlMs: number,
    private readonly now: () => number,
  ) {}

  get(key: string): V | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    if (entry.expiresAt <= this.now()) return;
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V): void {
    this.#entries.delete(key);
    this.#entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.#entries.size > this.size) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.#entries.delete(key);
  }

  /** Drop every entry whose key `match` accepts. */
  deleteWhere(match: (key: string) => boolean): void {
    for (const key of this.#entries.keys()) if (match(key)) this.#entries.delete(key);
  }

  clear(): void {
    this.#entries.clear();
  }
}

type JsonFrame =
  | { container: readonly unknown[]; keys?: undefined; index: number }
  | { container: Record<string, unknown>; keys: string[]; index: number };

/** Count an escaped JSON string only if its unescaped length could fit. */
function quotedJsonBytes(value: string, remaining: number): number {
  return value.length + 2 > remaining
    ? remaining + 1
    : Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Measure parsed JSON under the remaining cache budget without building its
 * serialized form. Each frame holds only the active container and its next
 * position, so a wide array does not grow the traversal stack.
 */
function jsonByteLength(value: unknown, limit: number): number | undefined {
  try {
    const frames: JsonFrame[] = [];
    let next = value;
    let bytes = 0;
    while (true) {
      if (Array.isArray(next)) {
        bytes += 2 + Math.max(0, next.length - 1);
        if (next.length > 0) frames.push({ container: next, index: 0 });
      } else if (isRecord(next)) {
        const keys = Object.keys(next);
        bytes += 2 + keys.length + Math.max(0, keys.length - 1);
        if (keys.length > 0) frames.push({ container: next, keys, index: 0 });
      } else if (typeof next === 'string') {
        bytes += quotedJsonBytes(next, limit - bytes);
      } else if (typeof next === 'number') {
        // JSON.parse can produce Infinity from an exponent outside Number's range.
        bytes += Number.isFinite(next) ? String(next).length : 4;
      } else {
        // The other values produced by JSON.parse are null, true and false.
        bytes += next === false ? 5 : 4;
      }
      if (bytes > limit) return;

      while (true) {
        const frame = frames.at(-1);
        if (frame === undefined) return bytes;
        if (frame.keys) {
          const key = frame.keys[frame.index++];
          if (key !== undefined) {
            bytes += quotedJsonBytes(key, limit - bytes);
            if (bytes > limit) return;
            next = frame.container[key];
            if (frame.index === frame.keys.length) frames.pop();
            break;
          }
        } else if (frame.index < frame.container.length) {
          next = frame.container[frame.index++];
          if (frame.index === frame.container.length) frames.pop();
          break;
        }
        frames.pop();
      }
    }
  } catch (error) {
    if (error instanceof RangeError) return;
    throw error;
  }
}

/** Freeze a parsed JSON value and everything inside it, iteratively, whatever its depth. */
function deepFreeze(value: unknown): void {
  const pending = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next !== 'object' || next === null || Object.isFrozen(next)) continue;
    Object.freeze(next);
    for (const child of Object.values(next)) pending.push(child);
  }
}

interface HitEntry {
  /** What the entry is charged: the hit's UTF-8 JSON length plus its keys'. */
  bytes: number;
  expiresAt: number;
  hit: RawHit;
  /** `String(hit.id)`. */
  id: string;
  /** The lookup keys (`kind:value`) that resolved to the hit. */
  keys: string[];
}

/**
 * Lookup hits, each stored once by hit id however many lookup keys resolved
 * to it, LRU-evicted by charged bytes and expiring a fixed time after the read
 * that stored them (a cached read does not extend it). A hit is frozen as it
 * is stored, so no caller of a later lookup sees another caller's change; one
 * whose charge passes the cap, or that cannot be measured, is not stored.
 */
class HitCache {
  readonly #entries = new Map<string, HitEntry>();
  readonly #keys = new Map<string, HitEntry>();
  #bytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly ttlMs: number,
    private readonly now: () => number,
  ) {}

  get(key: string): RawHit | undefined {
    const entry = this.#keys.get(key);
    if (!entry) return;
    if (entry.expiresAt <= this.now()) {
      this.#drop(entry);
      return;
    }
    this.#entries.delete(entry.id);
    this.#entries.set(entry.id, entry);
    return entry.hit;
  }

  /** Store `hit` under `keys`, keeping the keys a live entry for the same id already had. */
  set(keys: readonly string[], hit: RawHit): void {
    const id = String(hit.id);
    const previous = this.#entries.get(id);
    const held = previous && previous.expiresAt > this.now() ? previous.keys : [];
    if (previous) this.#drop(previous);
    const allKeys = [...new Set([...held, ...keys])];
    const keyBytes = allKeys.reduce((sum, key) => sum + Buffer.byteLength(key, 'utf8'), 0);
    if (keyBytes > this.maxBytes) return;
    const hitBytes = jsonByteLength(hit, this.maxBytes - keyBytes);
    if (hitBytes === undefined) return;
    const bytes = hitBytes + keyBytes;
    deepFreeze(hit);
    const entry: HitEntry = { id, hit, keys: allKeys, bytes, expiresAt: this.now() + this.ttlMs };
    this.#entries.set(id, entry);
    for (const key of allKeys) this.#keys.set(key, entry);
    this.#bytes += bytes;
    for (const oldest of this.#entries.values()) {
      if (this.#bytes <= this.maxBytes) break;
      this.#drop(oldest);
    }
  }

  /**
   * Map one more key to the live entry for hit id `id`, charging the key's
   * bytes and keeping the entry's expiry; nothing when no live entry holds it.
   */
  alias(key: string, id: string): void {
    const entry = this.#entries.get(id);
    if (!entry || entry.expiresAt <= this.now() || entry.keys.includes(key)) return;
    const bytes = Buffer.byteLength(key, 'utf8');
    entry.keys.push(key);
    entry.bytes += bytes;
    this.#bytes += bytes;
    this.#keys.set(key, entry);
    for (const oldest of this.#entries.values()) {
      if (this.#bytes <= this.maxBytes) break;
      this.#drop(oldest);
    }
  }

  clear(): void {
    this.#entries.clear();
    this.#keys.clear();
    this.#bytes = 0;
  }

  /** Remove an entry, and each of its keys a newer entry has not taken over. */
  #drop(entry: HitEntry): void {
    this.#entries.delete(entry.id);
    this.#bytes -= entry.bytes;
    for (const key of entry.keys) if (this.#keys.get(key) === entry) this.#keys.delete(key);
  }
}

/** A lookup's cache key: the classified kind and value, a DOI in the case it was given. */
function lookupKey(id: ClassifiedId): string {
  return `${id.kind}:${id.value}`;
}

const RunListSchema = z.record(
  z.string().regex(/^\d+$/),
  z.array(z.tuple([z.number().int(), z.number().int()])),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSearchEnvelope(json: unknown): RawSearchResponse | undefined {
  if (!isRecord(json) || !isRecord(json.hits)) return;
  const { hits, total } = json.hits;
  if (!Array.isArray(hits) || typeof total !== 'number') return;
  if (!hits.every((hit) => isRecord(hit) && isRecord(hit.metadata))) return;
  return json as unknown as RawSearchResponse;
}

function parseMetadataEnvelope(json: unknown): RawHit | undefined {
  if (!isRecord(json) || !isRecord(json.metadata)) return;
  return json as unknown as RawHit;
}

/** The per-index route's envelope: the entry for exactly `key`, with a `files` array. */
function indexEnvelope(key: string): (json: unknown) => RawFileIndex | undefined {
  return (json) =>
    isRecord(json) && json.key === key && Array.isArray(json.files)
      ? (json as RawFileIndex)
      : undefined;
}

/** A manifest's record-level fields, without its file lists. */
function headOf({ recid, title, availability, availability_details }: RecordHead): RecordHead {
  return definedOnly<RecordHead>({ recid, title, availability, availability_details });
}

/**
 * The message for a call whose 50 s budget ran out mid-request: it names the
 * portal, the budget and the next step, never an operation name or a
 * millisecond figure. A record GET names the record and its portal page,
 * whose pager lists the files the API could not send in time.
 */
function deadlineMessage(recid?: string): string {
  const budget = `this call's ${CALL_BUDGET_MS / 1000} s budget`;
  return recid === undefined
    ? `${SERVICE_LABEL} did not answer within ${budget}; call again in a minute.`
    : `${SERVICE_LABEL} did not finish sending record ${recid} within ${budget}; call again in a minute, or browse its files at ${recordUrl(recid)}.`;
}

/**
 * The first sentence of a `response_too_large` message: how `what` (`page 3
 * at limit 1000`, `the records for 4 identifiers`) failed to arrive, with the
 * bytes the portal declared and the bytes received. A length the portal did
 * not declare is said to be unknown.
 */
export function tooLargeSentence(response: ResponseTooLarge, what: string): string {
  const { ceilingBytes, cut, declaredBytes, receivedBytes } = response;
  const ceiling = `the ${ceilingBytes / MiB} MiB this server reads for one search`;
  if (cut === 'deadline') {
    const arrived =
      declaredBytes === undefined
        ? `${receivedBytes} bytes had arrived, of a length it did not declare`
        : `${receivedBytes} of its ${declaredBytes} bytes had arrived`;
    return `${SERVICE_LABEL} was still sending ${what} when this call's ${CALL_BUDGET_MS / 1000} s budget ran out: ${arrived}.`;
  }
  return declaredBytes !== undefined && declaredBytes > ceilingBytes
    ? `${SERVICE_LABEL} declared ${declaredBytes} bytes for ${what}, more than ${ceiling}, so none of it was read.`
    : `${SERVICE_LABEL} sent more than ${ceiling} for ${what}; reading stopped at ${receivedBytes} bytes.`;
}

/**
 * The share of a too-large response that fits one call: the part that
 * arrived before the deadline, or the ceiling's part of the declared length;
 * a quarter when the portal declared no length.
 */
export function fittingShare(response: ResponseTooLarge): number {
  const { ceilingBytes, cut, declaredBytes, receivedBytes } = response;
  if (declaredBytes === undefined) return 1 / 4;
  return (cut === 'deadline' ? receivedBytes : ceilingBytes) / declaredBytes;
}

function upstreamUnreadable(
  message: string,
  data: Record<string, unknown> = {},
  cause?: unknown,
): McpError {
  return serviceUnavailable(
    message,
    { reason: 'upstream_unreadable', ...data },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Read a body as UTF-8 text, counting its declared and received bytes into
 * `progress` and cancelling the stream once it passes `limitBytes`. With
 * `stall`, a wait of `stall.ms` for the next chunk calls `stall.cut`, which
 * aborts the request and so fails the pending read.
 */
async function readBounded(
  response: Response,
  limitBytes: number,
  progress: BodyRead,
  stall?: Stall,
): Promise<string> {
  const tooLarge = () =>
    upstreamUnreadable(
      `${SERVICE_LABEL} sent a response larger than this endpoint's ${limitBytes / MiB} MiB ceiling.`,
      { retryable: false, limitBytes },
    );
  const length = response.headers.get('content-length');
  if (length !== null && /^\d+$/.test(length)) progress.declaredBytes = Number(length);
  if ((progress.declaredBytes ?? 0) > limitBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parts: string[] = [];
  for (;;) {
    const timer = stall && setTimeout(stall.cut, stall.ms);
    const chunk = await reader.read().finally(() => clearTimeout(timer));
    if (chunk.done) break;
    progress.receivedBytes += chunk.value.byteLength;
    if (progress.receivedBytes > limitBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    parts.push(decoder.decode(chunk.value, { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join('');
}

/**
 * The size report for a request that ended on `error` with `body` as its last
 * 200 body: past `ceilingBytes` (declared or counted), or cut by the call's
 * deadline after some of it arrived. Anything else is not a size failure.
 */
function tooLargeReport(
  error: McpError,
  body: BodyRead | undefined,
  ceilingBytes: number,
): ResponseTooLarge | undefined {
  if (!body) return;
  const { declaredBytes, receivedBytes } = body;
  const sizes = {
    ceilingBytes,
    ...(declaredBytes === undefined ? {} : { declaredBytes }),
    receivedBytes,
    error,
  };
  if ((declaredBytes ?? 0) > ceilingBytes || receivedBytes > ceilingBytes) {
    return { cut: 'ceiling', ...sizes };
  }
  const deadline = error.data?.reason === 'retry_deadline_exceeded';
  if (deadline && body.interrupted && receivedBytes > 0) return { cut: 'deadline', ...sizes };
  return;
}

/** The 400 body as a rejection; a non-JSON body becomes the message itself. */
function toRejection(text: string): SearchRejection {
  try {
    const json: unknown = JSON.parse(text);
    if (isRecord(json) && typeof json.message === 'string') {
      const errors = Array.isArray(json.errors)
        ? json.errors.filter(isRecord).map((error) => ({
            ...(typeof error.field === 'string' ? { field: error.field } : {}),
            ...(typeof error.message === 'string' ? { message: error.message } : {}),
          }))
        : undefined;
      return { status: 400, message: json.message, ...(errors ? { errors } : {}) };
    }
  } catch {
    // Not JSON: fall through and carry the raw text.
  }
  return { status: 400, message: text.trim().slice(0, 500) || 'Bad request.' };
}

/**
 * An unexpected status as a thrown error. The response is rebuilt without its
 * `retry-after` header and its reason phrase. The portal sends
 * `retry-after: 60` on every response; only a 429 reads it (Decision 10), so a
 * 5xx carrying it into `data.retryAfter` would make `withRetry` fail fast
 * instead of retrying. The reason phrase is upstream text, so it stays out of
 * the message and is kept as received in `data.statusText`.
 */
function unexpectedStatus(response: Response): Promise<McpError> {
  const headers = new Headers(response.headers);
  headers.delete('retry-after');
  return httpErrorFromResponse(new Response(response.body, { status: response.status, headers }), {
    service: SERVICE_LABEL,
    ...(response.statusText ? { data: { statusText: response.statusText } } : {}),
  });
}

function parseRetryAfterSeconds(value: string | null): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : DEFAULT_RETRY_AFTER_S;
}

/** The deepest match search pages to: the portal rejects `page × size > 10000` with a 400. */
export const PAGE_WINDOW = 10_000;

/** True for the portal's 400 for `page × size > 10000`. */
export function isPageWindowRejection(rejection: SearchRejection): boolean {
  return rejection.message.startsWith('Maximum number of');
}

function appendAll(query: URLSearchParams, name: string, values: readonly string[] | undefined) {
  for (const value of values ?? []) query.append(name, value);
}

/** Build the search query string from allowlisted names only. */
function searchQuery(params: SearchParams): URLSearchParams {
  const query = new URLSearchParams();
  if (params.q !== undefined) query.set('q', params.q);
  appendAll(query, 'type', params.type);
  appendAll(query, 'experiment', params.experiment);
  appendAll(query, 'collision_energy', params.collision_energy);
  appendAll(query, 'collision_type', params.collision_type);
  appendAll(query, 'file_type', params.file_type);
  appendAll(query, 'availability', params.availability);
  appendAll(query, 'collections', params.collections);
  appendAll(query, 'category', params.category);
  appendAll(query, 'keywords', params.keywords);
  appendAll(query, 'magnet_polarity', params.magnet_polarity);
  appendAll(query, 'stripping_stream', params.stripping_stream);
  appendAll(query, 'stripping_version', params.stripping_version);
  if (params.year !== undefined) query.set('year', params.year);
  if (params.number_events !== undefined) query.set('number_events', params.number_events);
  if (params.sort !== undefined) query.set('sort', params.sort);
  query.set('size', String(params.size));
  if (params.page !== undefined) query.set('page', String(params.page));
  if (params.skipFiles ?? true) query.set('skip_files', '1');
  query.set('ondemand', 'true');
  return query;
}

/** Quote a value validated to contain no `"` or `\` for an OpenSearch phrase clause. */
function quoted(values: readonly string[]): string {
  return values.map((value) => `"${value}"`).join(' OR ');
}

/** The OR-joined `q` for a lookup, one clause per identifier form present. */
function lookupQuery(ids: readonly ClassifiedId[]): string | undefined {
  const of = (kind: ClassifiedId['kind']) =>
    ids.filter((id) => id.kind === kind).map((id) => id.value);
  const clauses: string[] = [];
  const recids = of('recid');
  const dois = of('doi');
  const paths = [...new Set(of('cms_dataset_path'))];
  const slugs = of('doc_slug');
  if (recids.length > 0) clauses.push(`recid:(${recids.join(' OR ')})`);
  if (dois.length > 0) clauses.push(`doi:(${quoted(dois)})`);
  if (paths.length > 0) clauses.push(`title:(${quoted(paths)})`);
  if (slugs.length > 0) clauses.push(`slug:(${quoted(slugs)})`);
  return clauses.length > 0 ? clauses.join(' OR ') : undefined;
}

/** Whether a hit resolves a classified id (the match rules of `cern_opendata_get_records`). */
function hitMatches(hit: RawHit, id: ClassifiedId): boolean {
  const meta = hit.metadata;
  switch (id.kind) {
    case 'recid':
      return str(meta.recid) === id.value;
    case 'doi':
      return str(meta.doi)?.toUpperCase() === id.value.toUpperCase();
    case 'cms_dataset_path':
      return str(meta.title) === id.value;
    case 'doc_slug':
      return str(meta.slug) === id.value;
    default:
      return false;
  }
}

/** The canonical ID if this metadata represents the supplied PID or its legacy alias. */
function matchingRecid(metadata: RawHit['metadata'], requested: string): string | undefined {
  const canonical = str(metadata.recid);
  if (canonical === requested) return canonical;
  const alias = recidAlias(requested);
  if (
    alias &&
    canonical === alias.recid &&
    strList(metadata.experiment)?.some(
      (experiment) => experiment.toLowerCase() === alias.experiment,
    )
  ) {
    return canonical;
  }
  return undefined;
}

/**
 * Client for `https://opendata.cern.ch`. Every method takes the call's
 * {@link Budget} (from {@link CernOpenDataService.startBudget}) and the request
 * `ctx`; all requests share one pacer.
 */
export class CernOpenDataService {
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #sleep: Sleep;
  readonly #userAgent: string;
  readonly #pacer: Pacer;
  readonly #manifests: TtlLru<CompactManifest>;
  /** Verified file-route aliases point to the canonical keys used by all file caches. */
  readonly #recordAliases: TtlLru<string>;
  /** Index reads whose search found the record, with its head, by `{recid}/{key}` (a recid holds no `/`). */
  readonly #indexes: TtlLru<IndexListing>;
  /** Record heads from index reads' searches, by recid, so another key of the record skips the search. */
  readonly #heads: TtlLru<RecordHead>;
  /** Hits that resolved lookup inputs, by hit id, reachable from each input's `kind:value`. */
  readonly #hits: HitCache;
  readonly #certifications: BoundedCache<RunList>;
  // Leave two of the four portal slots available even if every optional read stalls.
  readonly #tableSlots = createPacer({ name: 'cern-luminosity', maxConcurrent: 2 });
  readonly #luminosity: BoundedCache<Fetched<LuminosityTable>>;
  readonly #dictionaries: BoundedCache<Fetched<VariableDictionary>>;
  /** Counts manifests cached; an index read that saw it change while in flight is not cached. */
  #manifestEpoch = 0;
  readonly #listCacheTtlMs: number;
  #runLists: { expiresAt: number; lists: ValidatedRunList[] } | undefined;
  /** Last rate-limit headers seen (best effort; the portal's counter is per backend). */
  #gate: { remaining: number; resetAtMs: number } | undefined;

  constructor(options: CernOpenDataServiceOptions = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#userAgent = options.userAgent ?? 'cern-opendata-mcp-server';
    this.#manifests = new TtlLru(
      options.manifestCache?.size ?? 8,
      options.manifestCache?.ttlMs ?? CACHE_TTL_MS,
      this.#now,
    );
    const indexCacheSize = options.indexCache?.size ?? 16;
    const indexCacheTtlMs = options.indexCache?.ttlMs ?? CACHE_TTL_MS;
    this.#recordAliases = new TtlLru(indexCacheSize, CACHE_TTL_MS, this.#now);
    this.#indexes = new TtlLru(indexCacheSize, indexCacheTtlMs, this.#now);
    this.#heads = new TtlLru(indexCacheSize, indexCacheTtlMs, this.#now);
    this.#hits = new HitCache(
      options.lookupCache?.maxBytes ?? 8 * MiB,
      options.lookupCache?.ttlMs ?? CACHE_TTL_MS,
      this.#now,
    );
    this.#listCacheTtlMs = options.listCacheTtlMs ?? CACHE_TTL_MS;
    this.#certifications = new BoundedCache({
      name: 'cern-certifications',
      maxBytes: 2 * MiB,
      ttlMs: CACHE_TTL_MS,
      now: this.#now,
    });
    this.#luminosity = new BoundedCache({
      name: 'cern-luminosity',
      maxBytes: 2 * MiB,
      // A missing table should not use another request on every page of certified runs.
      ttlMs: ({ status }) => (status === 200 ? CACHE_TTL_MS : RATE_WINDOW_MS),
      now: this.#now,
    });
    this.#dictionaries = new BoundedCache({
      name: 'cern-variable-dictionaries',
      maxBytes: 8 * MiB,
      ttlMs: ({ status }) => (status === 200 ? CACHE_TTL_MS : 0),
      now: this.#now,
    });
    this.#pacer = createPacer({
      name: 'cern-opendata',
      limits: [{ requests: 50, perMs: RATE_WINDOW_MS }],
      maxConcurrent: 4,
      cooldown: { baseMs: 60_000, maxMs: 120_000 },
    });
  }

  /** A fresh 50 s budget; start one per tool call and pass it to every method. */
  startBudget(): Budget {
    return { deadlineAt: this.#now() + CALL_BUDGET_MS };
  }

  /**
   * One search page. Resolves with `{ kind: 'page' }`, `{ kind: 'rejected' }`
   * carrying the portal's 400 (`The syntax of the search query is invalid.`,
   * `Maximum number of 10000 results have been reached.`, …), or
   * `{ kind: 'server_error' }` carrying the error retries ended on when every
   * attempt answered 500. Every other failure throws. A caller that can ask
   * for less passes `tooLarge`, and a page still arriving at the call's
   * deadline or past the 64 MiB ceiling fails with the error it builds.
   */
  async search(
    params: SearchParams,
    budget: Budget,
    ctx: Context,
    tooLarge?: (response: ResponseTooLarge) => Error,
  ): Promise<SearchOutcome> {
    const statuses: number[] = [];
    let fetched: Fetched<RawSearchResponse>;
    try {
      fetched = await this.#request(
        {
          route: 'search',
          url: `${PORTAL_ORIGIN}/api/records/?${searchQuery(params).toString()}`,
          operation: 'CernOpenData.search',
          parse: parseSearchEnvelope,
          onStatus: (status) => statuses.push(status),
          ...(tooLarge ? { tooLarge } : {}),
        },
        budget,
        ctx,
      );
    } catch (error) {
      const everyAttempt500 =
        error instanceof McpError &&
        error.data?.status === 500 &&
        statuses.length === error.data.retryAttempts &&
        statuses.every((status) => status === 500);
      if (everyAttempt500) return { kind: 'server_error', error };
      throw error;
    }
    if (fetched.status === 400) return { kind: 'rejected', rejection: fetched.rejection };
    if (fetched.status === 404) throw upstreamUnreadable(`${SERVICE_LABEL} search answered 404.`);
    const { body } = fetched;
    return {
      kind: 'page',
      page: {
        hits: body.hits.hits,
        total: body.hits.total,
        aggregations: body.aggregations ?? {},
      },
    };
  }

  /**
   * A search the server built itself, from validated input only: a 400 means
   * the server built it wrong, so it is raised as `InternalError`, and a 500
   * on every attempt is thrown as the `ServiceUnavailable` retries ended on.
   * `tooLarge` is passed through to {@link search}.
   */
  async searchBuilt(
    params: SearchParams,
    budget: Budget,
    ctx: Context,
    tooLarge?: (response: ResponseTooLarge) => Error,
  ): Promise<SearchPage> {
    const outcome = await this.search(params, budget, ctx, tooLarge);
    if (outcome.kind === 'server_error') throw outcome.error;
    if (outcome.kind === 'rejected') {
      throw internalError(
        `${SERVICE_LABEL} rejected a query this server built: ${noticeValue(outcome.rejection.message)}`,
        { upstreamMessage: outcome.rejection.message },
      );
    }
    return outcome.page;
  }

  /**
   * Resolve classified ids: those whose `kind:value` resolved within the last
   * 15 minutes come from the lookup cache, and the rest in one search (`q` of
   * OR-joined clauses, `size=100`, `sort=bestmatch`), plus at most one retry
   * with missed uppercased DOIs and possible numeric alias targets. Exact
   * recids win, even when a numeric record has a matching experiment. Ids
   * resolving to one record collapse into one match, ordered by first matching
   * input; `missing` keeps input order
   * and includes every `unrecognized` id. No request is made when no
   * uncached id is recognized. A failed retry fails the call (Decision 23).
   * Only a lookup whose searches all succeeded stores its hits, and only the
   * hits that resolved an input; misses are searched again every time
   * (Decision 52). `tooLarge` builds the error for a search answer too large
   * for the call (see {@link search}), told how many ids that search carried.
   */
  async lookup(
    ids: readonly ClassifiedId[],
    budget: Budget,
    ctx: Context,
    tooLarge?: (response: ResponseTooLarge, ids: number) => Error,
  ): Promise<{ matches: LookupMatch[]; missing: ClassifiedId[] }> {
    const recognized = ids.filter((id) => id.kind !== 'unrecognized');
    const cached = new Map<string, RawHit>();
    for (const id of recognized) {
      const key = lookupKey(id);
      if (cached.has(key)) continue;
      const hit = this.#hits.get(key);
      if (hit) cached.set(key, hit);
    }
    const uncached = recognized.filter((id) => !cached.has(lookupKey(id)));
    const hits = await this.#lookupHits(uncached, budget, ctx, tooLarge);
    const cachedHits = [...cached.values()];
    const cachedDoiMatch = (id: ClassifiedId) =>
      id.kind === 'doi' ? cachedHits.find((hit) => hitMatches(hit, id)) : undefined;

    const missedDois = uncached.filter(
      (id) =>
        id.kind === 'doi' &&
        id.value !== id.value.toUpperCase() &&
        !hits.some((hit) => hitMatches(hit, id)) &&
        !cachedDoiMatch(id),
    );
    const aliasTargets = new Set<string>();
    for (const id of uncached) {
      if (id.kind !== 'recid') continue;
      const alias = recidAlias(id.value);
      if (
        alias &&
        !hits.some((hit) => str(hit.metadata.recid) === alias.recid || hitMatches(hit, id))
      ) {
        aliasTargets.add(alias.recid);
      }
    }
    const fallbackIds: ClassifiedId[] = [
      ...missedDois.map((id) => ({ ...id, value: id.value.toUpperCase() })),
      ...[...aliasTargets].map((value): ClassifiedId => ({ input: value, kind: 'recid', value })),
    ];
    if (fallbackIds.length > 0) {
      hits.push(...(await this.#lookupHits(fallbackIds, budget, ctx, tooLarge)));
    }

    const matches = new Map<string, LookupMatch>();
    const missing: ClassifiedId[] = [];
    const fresh = new Map<RawHit, string[]>();
    const aliases: [key: string, id: string][] = [];
    for (const id of ids) {
      const key = lookupKey(id);
      const searched =
        hits.find((hit) => hitMatches(hit, id)) ??
        (id.kind === 'recid'
          ? hits.find((hit) => matchingRecid(hit.metadata, id.value) !== undefined)
          : undefined);
      const hit =
        id.kind === 'unrecognized'
          ? undefined
          : (cached.get(key) ?? searched ?? cachedDoiMatch(id));
      if (!hit) {
        missing.push(id);
        continue;
      }
      if (!cached.has(key)) {
        if (hit === searched) fresh.set(hit, [...(fresh.get(hit) ?? []), key]);
        else aliases.push([key, String(hit.id)]);
      }
      const existing = matches.get(String(hit.id));
      if (existing) existing.matchedInputs.push(id.input);
      else matches.set(String(hit.id), { hit, matchedInputs: [id.input] });
    }
    for (const [hit, keys] of fresh) this.#hits.set(keys, hit);
    for (const [key, id] of aliases) this.#hits.alias(key, id);
    return { matches: [...matches.values()], missing };
  }

  async #lookupHits(
    ids: readonly ClassifiedId[],
    budget: Budget,
    ctx: Context,
    tooLarge: ((response: ResponseTooLarge, ids: number) => Error) | undefined,
  ): Promise<RawHit[]> {
    const q = lookupQuery(ids);
    if (q === undefined) return [];
    const page = await this.searchBuilt(
      { q, size: 100, sort: 'bestmatch' },
      budget,
      ctx,
      tooLarge && ((response) => tooLarge(response, ids.length)),
    );
    return page.hits;
  }

  /** Find the exact recid or verify a prefixed alias with lightweight search. */
  async findRecord(
    recid: string,
    budget: Budget,
    ctx: Context,
  ): Promise<(RawHit & { recid: string }) | null> {
    const page = await this.searchBuilt({ q: `recid:${recid}`, size: 1 }, budget, ctx);
    const exact = page.hits.find((hit) => str(hit.metadata.recid) === recid);
    if (exact) return { ...exact, recid };
    const alias = recidAlias(recid);
    if (!alias) return null;
    const fallback = await this.searchBuilt({ q: `recid:${alias.recid}`, size: 1 }, budget, ctx);
    const hit = fallback.hits.find(
      (candidate) => matchingRecid(candidate.metadata, recid) === alias.recid,
    );
    return hit ? { ...hit, recid: alias.recid } : null;
  }

  /**
   * The record's compact file manifest from `GET /api/records/{recid}` (32 MiB
   * ceiling, an attempt cut only at the call's deadline), or `null` on 404.
   * Successful reads are cached (LRU, 15 min) and drop the record's cached
   * index reads and head, so once the manifest is evicted no older read of
   * the record is served again.
   */
  async getManifest(recid: string, budget: Budget, ctx: Context): Promise<CompactManifest | null> {
    const requested = this.#recordAliases.get(recid) ?? recid;
    const cached = this.#manifests.get(requested);
    if (cached) return cached;
    const fetched = await this.#request(
      {
        route: 'record',
        url: `${PORTAL_ORIGIN}/api/records/${encodeURIComponent(requested)}`,
        operation: 'CernOpenData.getManifest',
        parse: parseMetadataEnvelope,
        recid,
      },
      budget,
      ctx,
    );
    if (fetched.status !== 200) return null;
    const { metadata } = fetched.body;
    const canonical =
      str(metadata.recid) === undefined ? requested : matchingRecid(metadata, requested);
    if (!canonical) return null;
    const manifest = toManifest(canonical, metadata);
    if (canonical !== recid) this.#recordAliases.set(recid, canonical);
    this.#manifests.set(canonical, manifest);
    this.#manifestEpoch++;
    this.#heads.delete(canonical);
    this.#indexes.deleteWhere((key) => key.startsWith(`${canonical}/`));
    return manifest;
  }

  /**
   * One file index with its record's head, read without the full record
   * (Decision 44). A cached manifest answers with no request. Otherwise
   * `GET /record/{recid}/file_index/{key}` (8 MiB ceiling, the key one path
   * segment, no query string, since `?qos=online` drops files) runs beside the
   * record's files-skipped `q=recid:` search, which supplies the head and
   * tells a 404 for a missing index from one for a missing record. Either read
   * failing fails the call. A head already cached for the recid stands in for
   * the search. `.`, `..` and a key that is not well-formed Unicode (it cannot
   * be percent-encoded) are `index_not_found` without a request (Decision 39).
   * A found index is cached per recid and key when the search found its
   * record, and the head per recid (LRU, 15 min), unless a manifest was cached
   * while the read was in flight.
   */
  async getIndex(recid: string, key: string, budget: Budget, ctx: Context): Promise<IndexLookup> {
    const requested = this.#recordAliases.get(recid) ?? recid;
    const manifest = this.#manifests.get(requested);
    if (manifest) {
      const index = manifest.indexes.find((entry) => entry.key === key);
      return index
        ? { kind: 'found', listing: { record: headOf(manifest), index } }
        : { kind: 'index_not_found' };
    }
    if (pathSegment(key) === undefined || !key.isWellFormed()) return { kind: 'index_not_found' };
    const cacheKey = `${requested}/${key}`;
    const cached = this.#indexes.get(cacheKey);
    if (cached) return { kind: 'found', listing: cached };

    const cachedHead = this.#heads.get(requested);
    const epoch = this.#manifestEpoch;
    const readIndex = (id: string) =>
      this.#request(
        {
          route: 'index',
          url: `${PORTAL_ORIGIN}/record/${encodeURIComponent(id)}/file_index/${encodeURIComponent(key)}`,
          operation: 'CernOpenData.getIndex',
          parse: indexEnvelope(key),
        },
        budget,
        ctx,
      );
    const [first, hit] = await Promise.all([
      readIndex(requested),
      cachedHead ? undefined : this.findRecord(requested, budget, ctx),
    ]);
    const canonical = hit?.recid ?? requested;
    const head = cachedHead ?? (hit ? toRecordHead(canonical, hit.metadata) : undefined);
    const fetched =
      first.status === 404 && requested !== canonical ? await readIndex(canonical) : first;
    if (canonical !== recid) this.#recordAliases.set(recid, canonical);
    const cacheable = epoch === this.#manifestEpoch;
    if (hit && head && cacheable) this.#heads.set(canonical, head);
    if (fetched.status !== 200) return { kind: head ? 'index_not_found' : 'record_not_found' };
    const listing: IndexListing = {
      record: head ?? { recid: canonical },
      index: toCompactIndex(fetched.body, canonical),
    };
    if (head && cacheable) this.#indexes.set(`${canonical}/${key}`, listing);
    return { kind: 'found', listing };
  }

  /** A documentation or news page from `GET /api/docs/{slug}` (2 MiB ceiling), or `null` on 404. */
  async getDoc(slug: string, budget: Budget, ctx: Context): Promise<RawHit | null> {
    const fetched = await this.#request(
      {
        route: 'doc',
        url: `${PORTAL_ORIGIN}/api/docs/${encodeURIComponent(slug)}`,
        operation: 'CernOpenData.getDoc',
        parse: parseMetadataEnvelope,
      },
      budget,
      ctx,
    );
    return fetched.status === 200 ? fetched.body : null;
  }

  /**
   * Every list of the `CMS-Validated-Runs` collection, with file keys, sorted
   * by the number in the recid (`cms-1001` sorts as 1001). One search with
   * files included; cached for 15 minutes.
   */
  async getValidatedRunLists(budget: Budget, ctx: Context): Promise<ValidatedRunList[]> {
    if (this.#runLists && this.#runLists.expiresAt > this.#now()) return this.#runLists.lists;
    const page = await this.searchBuilt(
      { collections: [VALIDATED_RUNS_COLLECTION], size: 100, skipFiles: false },
      budget,
      ctx,
    );
    const recidNumber = (recid: string) => Number(recid.slice(recid.lastIndexOf('-') + 1));
    const lists = page.hits
      .flatMap((hit) => toValidatedRunList(hit) ?? [])
      .sort((a, b) => recidNumber(a.recid) - recidNumber(b.recid));
    this.#runLists = { lists, expiresAt: this.#now() + this.#listCacheTtlMs };
    return lists;
  }

  /**
   * A good-run list from `GET /record/{recid}/files/{key}` (2 MiB ceiling),
   * validated as `{ "<run>": [[first, last], …] }`. A 404 for a key the
   * collection listed clears the collection cache and throws
   * `upstream_unreadable`. Only versioned files can be reused across calls.
   */
  async getRunList(
    recid: string,
    key: string,
    budget: Budget,
    ctx: Context,
    version?: string,
  ): Promise<RunList> {
    const cacheKey = version && JSON.stringify([recid, key, version]);
    if (cacheKey) {
      const cached = this.#certifications.get(cacheKey);
      if (cached) return cached;
    }
    const fetched = await this.#request(
      {
        route: 'file',
        url: `${PORTAL_ORIGIN}/record/${encodeURIComponent(recid)}/files/${encodeURIComponent(key)}`,
        operation: 'CernOpenData.getRunList',
        parse: (json) => {
          const parsed = RunListSchema.safeParse(json);
          return parsed.success ? (parsed.data as RunList) : undefined;
        },
      },
      budget,
      ctx,
    );
    if (fetched.status !== 200) {
      this.#runLists = undefined;
      throw upstreamUnreadable(
        `${SERVICE_LABEL} answered 404 for file ${noticeValue(key)} of validated-run list ${noticeValue(recid)}, which the collection lists.`,
        { recid, key },
      );
    }
    if (cacheKey) this.#certifications.set(cacheKey, fetched.body);
    return fetched.body;
  }

  /** Read a published CMS per-run table, without applying the caller's selection. */
  getLuminosityTable(
    recid: string,
    key: string,
    budget: Budget,
    ctx: Context,
  ): Promise<LuminosityTable> {
    return this.#metadataFile(
      this.#luminosity,
      {
        route: 'file',
        operation: 'CernOpenData.getLuminosityTable',
        url: `${PORTAL_ORIGIN}/record/${encodeURIComponent(recid)}/files/${encodeURIComponent(key)}`,
        parseText: parseLuminosityTable,
      },
      budget,
      ctx,
      this.#tableSlots,
    );
  }

  /** Only the portal's public EOS subtree serves record dictionaries. */
  async getVariableDictionary(
    url: string,
    budget: Budget,
    ctx: Context,
  ): Promise<VariableDictionary> {
    const prefix = `${PORTAL_ORIGIN}/eos/opendata/`;
    if (
      !url.startsWith(prefix) ||
      url.endsWith('/') ||
      /[?#\\]|%(?:00|25|2f|5c)/i.test(url) ||
      new URL(url).href !== url
    ) {
      throw upstreamUnreadable(
        'The variable dictionary must be a file under /eos/opendata/ on the CERN Open Data portal.',
        { retryable: false },
      );
    }
    return await this.#metadataFile(
      this.#dictionaries,
      {
        route: 'file',
        operation: 'CernOpenData.getVariableDictionary',
        url,
        parse: parseVariableDictionary,
      },
      budget,
      ctx,
    );
  }

  /**
   * A shared download has its own signal and deadline. Each reader leaves at
   * its original call deadline, and the last departure cancels the download.
   */
  async #metadataFile<T extends object>(
    cache: BoundedCache<Fetched<T>>,
    spec: RequestSpec<T>,
    budget: Budget,
    ctx: Context,
    slots?: Pacer,
  ): Promise<T> {
    ctx.signal.throwIfAborted();
    const remainingMs = budget.deadlineAt - this.#now();
    if (remainingMs <= 0) throw timeout(deadlineMessage(), { reason: 'call_budget_exhausted' });
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(timeout(deadlineMessage(), { reason: 'retry_deadline_exceeded' })),
      remainingMs,
    );
    try {
      const result = await cache.getOrLoad(
        spec.url,
        (signal) => {
          const read = (active: AbortSignal) =>
            this.#request(spec, this.startBudget(), ctx, active);
          return slots ? slots.run(read, { signal, maxWaitMs: MAX_QUEUE_WAIT_MS }) : read(signal);
        },
        { signal: AbortSignal.any([ctx.signal, deadline.signal]) },
      );
      if (result.status !== 200)
        throw upstreamUnreadable('CERN Open Data could not find the published metadata file.', {
          status: result.status,
          retryable: false,
        });
      return result.body;
    } catch (error) {
      // The portal supplies the file URL. Even a 4xx here says nothing about the caller's arguments.
      if (
        ctx.signal.aborted ||
        !(error instanceof McpError) ||
        error.code === JsonRpcErrorCode.RequestCancelled ||
        error.code === JsonRpcErrorCode.RateLimited ||
        error.data?.reason === 'upstream_unreadable'
      )
        throw error;
      const status = error.data?.status;
      if (typeof status !== 'number' && error.code !== JsonRpcErrorCode.ServiceUnavailable)
        throw error;
      throw upstreamUnreadable(
        typeof status === 'number'
          ? `CERN Open Data answered HTTP ${status} for the linked metadata file.`
          : 'The linked CERN Open Data metadata file could not be read.',
        {
          ...(typeof status === 'number' ? { status } : {}),
          ...(error.data?.retryable === false ? { retryable: false } : {}),
        },
        error,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** Dispose the pacer (queued waiters are cancelled) and clear the caches. */
  dispose(): void {
    this.#pacer.dispose();
    this.#tableSlots.dispose();
    this.#certifications.clear();
    this.#hits.clear();
    this.#luminosity.clear();
    this.#dictionaries.clear();
    this.#manifests.clear();
    this.#recordAliases.clear();
    this.#indexes.clear();
    this.#heads.clear();
    this.#runLists = undefined;
  }

  /**
   * The HTTP boundary: retry outside, pacer inside, one deadline across every
   * attempt. A pacer or header-gate shed (`pacer_shed`) is re-thrown as the
   * declared `rate_limited` with its `retryAfter`; a deadline expiry stays
   * `Timeout` with `retry_deadline_exceeded`, reworded for the caller. With
   * `spec.tooLarge`, a 200 body past the route's ceiling, or one the deadline
   * cut after some of it arrived, fails with the error that builds instead,
   * unless the caller cancelled.
   */
  async #request<T>(
    spec: RequestSpec<T>,
    budget: Budget,
    ctx: Context,
    signal = ctx.signal,
  ): Promise<Fetched<T>> {
    const remainingMs = budget.deadlineAt - this.#now();
    if (remainingMs <= 0) {
      throw timeout(
        `The ${CALL_BUDGET_MS / 1000} s budget for this call ran out before ${SERVICE_LABEL} could be asked again.`,
        { reason: 'call_budget_exhausted', budgetMs: CALL_BUDGET_MS },
      );
    }
    const reading: Reading = { body: undefined };
    try {
      return await withRetry(
        (attempt) => {
          reading.body = undefined;
          return this.#pacer.run((signal) => this.#attempt(spec, budget, signal, ctx, reading), {
            signal: attempt.signal,
            maxWaitMs: Math.min(MAX_QUEUE_WAIT_MS, attempt.remainingMs),
          });
        },
        {
          maxRetries: 2,
          baseDelayMs: 1_000,
          maxDelayMs: 10_000,
          deadlineMs: remainingMs,
          signal,
          operation: spec.operation,
          context: ctx,
        },
      );
    } catch (error) {
      if (error instanceof McpError && error.data?.reason === 'pacer_shed') {
        const retryAfter = Number(error.data.retryAfter) || DEFAULT_RETRY_AFTER_S;
        // Only the header gate omits shedKind. A projected wait can include a 429 cooldown.
        const message =
          error.data.shedKind === 'wait_elapsed'
            ? `The request to ${SERVICE_LABEL} timed out waiting for a server slot. Retry after ${retryAfter} s.`
            : error.data.shedKind === 'wait_projected'
              ? `The server's local pacing or cooldown would delay the request to ${SERVICE_LABEL} past its queue limit. Retry after ${retryAfter} s.`
              : error.message;
        throw rateLimited(message, { reason: 'rate_limited', retryAfter }, { cause: error });
      }
      if (spec.tooLarge && !signal.aborted && error instanceof McpError) {
        const report = tooLargeReport(error, reading.body, ROUTES[spec.route].limitBytes);
        if (report) throw spec.tooLarge(report);
      }
      if (error instanceof McpError && error.data?.reason === 'retry_deadline_exceeded') {
        throw timeout(deadlineMessage(spec.recid), error.data, { cause: error });
      }
      throw error;
    }
  }

  /**
   * One attempt: header gate, fetch, status dispatch, bounded read. On every
   * route but the record GET, headers that take 30 s cut the attempt, and so
   * does a body that then goes 10 s without a byte; a body that keeps arriving
   * runs to the call's deadline. Neither cut is clamped to the time left:
   * `signal` alone carries the call's deadline, so its expiry always reads as
   * `retry_deadline_exceeded`. The attempt's 200 body is tracked in `reading`.
   */
  async #attempt<T>(
    spec: RequestSpec<T>,
    budget: Budget,
    signal: AbortSignal,
    ctx: Context,
    reading: Reading,
  ): Promise<Fetched<T>> {
    await this.#headerGate(budget, signal);
    const { headersTimeoutMs, stallMs } = ROUTES[spec.route];
    // A cut aborts the request with the Timeout it fails as, so that error is what the read rejects with.
    const perAttempt = new AbortController();
    const headersTimer =
      headersTimeoutMs === undefined
        ? undefined
        : setTimeout(
            () =>
              perAttempt.abort(
                timeout(`${SERVICE_LABEL} did not answer within ${headersTimeoutMs / 1000} s.`, {
                  timeoutMs: headersTimeoutMs,
                }),
              ),
            headersTimeoutMs,
          );
    const stall =
      stallMs === undefined
        ? undefined
        : {
            ms: stallMs,
            cut: () =>
              perAttempt.abort(
                timeout(`${SERVICE_LABEL} stopped sending its answer for ${stallMs / 1000} s.`, {
                  timeoutMs: stallMs,
                }),
              ),
          };
    try {
      const response = await this.#fetch(spec.url, {
        signal: AbortSignal.any([signal, perAttempt.signal]),
        headers: {
          accept: 'parseText' in spec ? 'text/plain' : 'application/json',
          'user-agent': this.#userAgent,
        },
        redirect: 'manual',
      });
      clearTimeout(headersTimer);
      this.#updateGate(response.headers);
      return await this.#dispatch(spec, response, ctx, reading, stall);
    } catch (error) {
      if (signal.aborted) {
        if (reading.body) reading.body.interrupted = true;
        throw error;
      }
      if (error instanceof McpError) throw error;
      if (perAttempt.signal.aborted) throw perAttempt.signal.reason;
      throw serviceUnavailable(
        `Could not reach ${SERVICE_LABEL}: ${error instanceof Error ? error.message : String(error)}`,
        {},
        { cause: error },
      );
    } finally {
      clearTimeout(headersTimer);
    }
  }

  async #dispatch<T>(
    spec: RequestSpec<T>,
    response: Response,
    ctx: Context,
    reading: Reading,
    stall: Stall | undefined,
  ): Promise<Fetched<T>> {
    const { accept, limitBytes } = ROUTES[spec.route];
    const { status } = response;
    spec.onStatus?.(status);
    if (status >= 300 && status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw serviceUnavailable(
        `${SERVICE_LABEL} answered ${status}, a redirect this server does not follow.`,
        { status, retryable: false },
      );
    }
    if (!accept.has(status)) {
      // The error's body excerpt is read under the same stall bound as a page.
      const timer = stall && setTimeout(stall.cut, stall.ms);
      throw await unexpectedStatus(response).finally(() => clearTimeout(timer));
    }
    if (status === 429) {
      await response.body?.cancel().catch(() => undefined);
      const retryAfter = parseRetryAfterSeconds(response.headers.get('retry-after'));
      throw rateLimited(
        `${SERVICE_LABEL} answered 429: its limit of 60 requests a minute per client IP is spent.`,
        { reason: 'rate_limited', retryAfter },
      );
    }
    if (status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 404 };
    }
    const progress: BodyRead = { receivedBytes: 0 };
    if (status === 200) reading.body = progress;
    const text = await readBounded(response, limitBytes, progress, stall);
    if (status === 400) return { status: 400, rejection: toRejection(text) };
    if ('parseText' in spec) {
      const body = spec.parseText(text);
      if (body === undefined)
        throw upstreamUnreadable('CERN Open Data returned an unreadable luminosity table.', {
          retryable: false,
        });
      return { status: 200, body };
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      ctx.log.debug('CERN Open Data body is not JSON', { operation: spec.operation });
      throw upstreamUnreadable(
        `${SERVICE_LABEL} answered with a body that is not JSON.`,
        {},
        error,
      );
    }
    const body = spec.parse(json);
    if (body === undefined) {
      throw upstreamUnreadable(
        `${SERVICE_LABEL} answered with JSON missing the expected ${spec.route} envelope.`,
      );
    }
    return { status: 200, body };
  }

  /**
   * Best-effort second guard behind the pacer: when the last response left
   * `x-ratelimit-remaining` ≤ 1 before `x-ratelimit-reset`, sleep to the reset
   * if it fits the budget, else shed with `pacer_shed`.
   */
  async #headerGate(budget: Budget, signal: AbortSignal): Promise<void> {
    if (!this.#gate || this.#gate.remaining > 1) return;
    const waitMs = this.#gate.resetAtMs - this.#now();
    if (waitMs <= 0) return;
    if (waitMs <= budget.deadlineAt - this.#now()) {
      await this.#sleep(waitMs, signal);
      return;
    }
    throw rateLimited(
      `${SERVICE_LABEL}'s rate-limit window resets in ${Math.ceil(waitMs / 1000)} s, past this call's deadline.`,
      { reason: 'pacer_shed', retryAfter: Math.ceil(waitMs / 1000) },
    );
  }

  /**
   * Record the last rate-limit headers. The reset is clamped to one window past
   * now: the portal's window is a minute, and a later reset (a skewed clock or
   * a faulty header) would otherwise shed every call until then, since a shed
   * sends no request that could bring fresher headers.
   */
  #updateGate(headers: Headers): void {
    const remaining = Number.parseInt(headers.get('x-ratelimit-remaining') ?? '', 10);
    const reset = Number.parseInt(headers.get('x-ratelimit-reset') ?? '', 10);
    if (Number.isFinite(remaining) && Number.isFinite(reset)) {
      this.#gate = { remaining, resetAtMs: Math.min(reset * 1000, this.#now() + RATE_WINDOW_MS) };
    }
  }
}

let service: CernOpenDataService | undefined;

/** Create the process-wide service. Call once from `createApp({ setup })`. */
export function initCernOpenDataService(options?: CernOpenDataServiceOptions): void {
  service = new CernOpenDataService(options);
}

/** The process-wide service; throws when `initCernOpenDataService()` has not run. */
export function getCernOpenDataService(): CernOpenDataService {
  if (!service) {
    throw new Error(
      'CernOpenDataService not initialized: call initCernOpenDataService() in createApp setup().',
    );
  }
  return service;
}
