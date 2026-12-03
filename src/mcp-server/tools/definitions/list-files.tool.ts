/**
 * @fileoverview cern_opendata_list_files — page through one record's file
 * manifest: its file indexes with URI-list URLs, and per file the XRootD URI,
 * HTTPS download URL, size, checksum and availability. Record scope reads the
 * record once (cached as a compact manifest); index scope reads only that
 * index unless the manifest is cached. Pages locally with an opaque cursor.
 * @module mcp-server/tools/definitions/list-files.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { AvailabilityCountsSchema } from '@/mcp-server/record-schema.js';
import { getCernOpenDataService } from '@/services/cern-opendata/cern-opendata-service.js';
import { recidAlias } from '@/services/cern-opendata/identifiers.js';
import { definedOnly, recordUrl } from '@/services/cern-opendata/normalize.js';
import {
  countOf,
  inline,
  inlineOrNA,
  NOT_AVAILABLE,
  noticeValue,
  oneLine,
  PORTAL_ORIGIN,
  printUrl,
} from '@/services/cern-opendata/text.js';
import type {
  CompactFile,
  CompactIndex,
  CompactManifest,
  RecordHead,
} from '@/services/cern-opendata/types.js';
import {
  applyLimit,
  composeNotice,
  finishListEnrichment,
  listEnrichment,
  startListEnrichment,
} from '../enrichment.js';
import { blankAsUnset, limitInput, recidInput } from '../inputs.js';

/** Child recids named in the umbrella-record notice. */
const CHILDREN_NAMED = 5;

/** The most entries one page returns. */
const MAX_LIMIT = 2_000;

/** The decoded cursor. Version 2 uses a combined offset in record scope. */
const CursorSchema = z.object({
  r: z.string(),
  i: z.string().nullable(),
  o: z.number().int().min(0),
  v: z.literal(2).optional(),
});

type FilesCursor = z.infer<typeof CursorSchema>;

function encodeCursor(cursor: FilesCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** The cursor's fields, or `undefined` when it is not base64url JSON of the expected shape. */
function decodeCursor(raw: string): FilesCursor | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return;
  }
  const parsed = CursorSchema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** A file key or EOS path as a URL path: each `/`-separated segment percent-encoded. */
function urlPath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/**
 * Whether a path can stand in a URL as a file: well-formed Unicode
 * (`encodeURIComponent` throws on a lone surrogate) with no `.` or `..`
 * segment, which the URL parser resolves, retargeting the URL, and no empty
 * segment, which names a directory or a doubled slash.
 */
function isUrlSafePath(path: string): boolean {
  return (
    path.isWellFormed() &&
    path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

/** The XRootD path of a file on the public EOS instance, from `/eos/opendata/` on (port optional). */
const EOS_OPENDATA_URI = /^root:\/\/eospublic\.cern\.ch(?::\d+)?\/+(eos\/opendata\/.+)$/;

/**
 * A file's HTTPS download URL. A keyed file is served at
 * `/record/{recid}/files/{key}`. A keyless one (some index members) is not,
 * so it gets the portal's EOS route built from its XRootD path,
 * `root://eospublic.cern.ch[:port]//eos/opendata/…` →
 * `https://opendata.cern.ch/eos/opendata/…`, and no URL for any other URI.
 * Either gets no URL when its key or path is not URL-safe (Decision 24).
 */
function httpsUrlOf(recid: string, file: CompactFile): string | undefined {
  if (file.key !== undefined) {
    if (!isUrlSafePath(file.key)) return;
    return `${PORTAL_ORIGIN}/record/${encodeURIComponent(recid)}/files/${urlPath(file.key)}`;
  }
  const path = EOS_OPENDATA_URI.exec(file.uri)?.[1];
  if (path === undefined || !isUrlSafePath(path)) return;
  return `${PORTAL_ORIGIN}/${urlPath(path)}`;
}

/** An index's URI-list or JSON URL, the key one encoded path segment as `getIndex` requests it. */
function indexUrl(recid: string, key: string, extension: 'txt' | 'json'): string {
  const keyed = key.replace(/\.(?:json|txt)$/i, '');
  return `${PORTAL_ORIGIN}/record/${encodeURIComponent(recid)}/file_index/${encodeURIComponent(`${keyed}.${extension}`)}`;
}

function toFileOut(recid: string, file: CompactFile) {
  return definedOnly<FileOut>({
    key: file.key,
    filename: file.filename,
    size_in_bytes: file.size,
    checksum: file.checksum,
    xrootd_uri: file.uri,
    https_url: httpsUrlOf(recid, file),
    availability: file.availability,
  });
}

function toIndexOut(recid: string, index: CompactIndex) {
  return definedOnly<IndexOut>({
    key: index.key,
    description: index.description,
    number_files: index.number_files,
    size_in_bytes: index.size,
    availability: index.availability,
    uri_list_url: indexUrl(recid, index.key, 'txt'),
    json_url: indexUrl(recid, index.key, 'json'),
  });
}

const FileSchema = z
  .object({
    key: z
      .string()
      .optional()
      .describe(
        'Portal file key; index members use <index>.json_<n>. Absent for keyless files, named by filename instead.',
      ),
    filename: z.string().optional().describe('Real file name, for index members.'),
    size_in_bytes: z.number().describe('File size in bytes.'),
    checksum: z.string().optional().describe('Checksum, such as adler32:1a2b3c4d.'),
    xrootd_uri: z.string().describe('XRootD URI (root://eospublic.cern.ch//eos/opendata/…).'),
    https_url: z
      .string()
      .optional()
      .describe(
        "HTTPS download URL on the portal: the record's files route for a keyed file, the /eos/opendata/ route for a keyless one. Absent when a keyless file's XRootD URI is not a file path under eospublic.cern.ch/eos/opendata/, or when the key or path holds a lone surrogate or an empty, . or .. segment.",
      ),
    availability: z
      .string()
      .optional()
      .describe('online, or on demand (on tape; request it on the record page first).'),
  })
  .describe('One file.');

const IndexSchema = z
  .object({
    key: z
      .string()
      .describe(
        'Index key (…_file_index.json, training_files.json, etc.); pass as index to page its files.',
      ),
    description: z.string().optional().describe('Index description as the portal states it.'),
    number_files: z.number().describe('Portal file count, else count of listed index files.'),
    size_in_bytes: z
      .number()
      .describe('Index size in bytes: portal total, else sum of listed file sizes.'),
    availability: AvailabilityCountsSchema.describe(
      'Portal availability counts; {} when unstated.',
    ),
    uri_list_url: z
      .string()
      .describe('Plain-text list of every XRootD URI in the index, one per line.'),
    json_url: z.string().describe('The index entry with its files, as JSON.'),
  })
  .describe('One file index (a group of files).');

const ListFilesOutput = z.object({
  recid: z.string().describe('The record id.'),
  title: z.string().optional().describe('Record title.'),
  availability: z
    .string()
    .optional()
    .describe('Record-level availability: online, partial, ondemand or requested.'),
  availability_details: AvailabilityCountsSchema.optional().describe(
    'File counts by availability state for the whole record.',
  ),
  scope: z
    .enum(['record', 'index'])
    .describe("record: the record's indexes and regular files; index: one index's files."),
  indexes: z
    .array(IndexSchema)
    .describe('File indexes on this page in record scope; the selected index in index scope.'),
  files: z
    .array(FileSchema)
    .describe('This page: regular files in record scope, index files in index scope.'),
  children: z
    .array(z.string().describe('One child recid.'))
    .describe('Child recids of a fileless umbrella record; empty otherwise.'),
  has_more: z.boolean().describe('True when more entries remain past this page.'),
  next_cursor: z
    .string()
    .optional()
    .describe('Pass as cursor, with the same recid and index, for the next page.'),
  portal_url: z.string().describe('The record page, where on-demand (tape) files are requested.'),
});

type FileOut = z.infer<typeof FileSchema>;
type IndexOut = z.infer<typeof IndexSchema>;
type ListFilesOut = z.infer<typeof ListFilesOutput>;

export const listFiles = tool('cern_opendata_list_files', {
  title: 'List CERN Open Data Record Files',
  description:
    "List one record's files: its file indexes (groups of related files) with their XRootD URI-list URLs, and per file the XRootD URI, HTTPS download URL, size, adler32 checksum and availability. Without index, page through the record's indexes first, then its regular files. With index, page through its member files and include the selected index as metadata. Files marked on demand sit on tape and must be requested on the record's portal page before download.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    recid: recidInput().describe(
      'Record id: up to 12 digits (6004), optionally after a lowercase experiment prefix (atlas-160006). cern_opendata_search_records and cern_opendata_get_records return it.',
    ),
    index: blankAsUnset(
      z.preprocess(
        (value) => (typeof value === 'string' ? value.trim().replace(/\.txt$/i, '.json') : value),
        z.string().max(300).optional(),
      ),
    ).describe(
      "A file index key from the indexes list, matched exactly (a .txt ending is read as .json). Omit to list the record's indexes and regular files.",
    ),
    cursor: blankAsUnset(z.string().max(500).optional()).describe(
      'next_cursor from the previous page, unchanged, with the same recid and index. Omit for the first page.',
    ),
    limit: limitInput(50, MAX_LIMIT, 'Entries per page'),
  }),
  output: ListFilesOutput,
  enrichment: listEnrichment(
    'Entries in scope: indexes and regular files in record scope, member files in index scope.',
  ),
  errors: [
    {
      reason: 'record_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No record has this recid: the portal answered 404 for the record, or, with index set, for the index while the record search found nothing.',
      recovery:
        'Call cern_opendata_search_records to find the record and its recid, then call cern_opendata_list_files with that recid.',
      severity: 'notice',
    },
    {
      reason: 'index_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'index names no file index of this record: the portal answered 404 for it while the record exists, the record lists no such key, or the key is ., .. or not well-formed Unicode.',
      recovery:
        "Call cern_opendata_list_files with this recid and no index to list the record's index keys, then pass one of them exactly.",
      severity: 'notice',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'cursor does not decode, was issued for another recid or index, or points past the end.',
      recovery:
        'Call cern_opendata_list_files again without cursor to restart from the first page, or pass next_cursor from the previous page unchanged with the same recid and index.',
      severity: 'notice',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: "The portal's 60-a-minute budget is spent: it answered 429, or the request could not start within the call's deadline. data.retryAfter is set.",
      recovery:
        'Wait the retryAfter seconds given in this error (the portal allows 60 requests a minute per IP), then call cern_opendata_list_files again with the same arguments.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unreadable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The portal answered with a body the server could not read: not JSON, missing the expected envelope, a file without its XRootD URI or size, a file index whose key is missing or cannot be URL-encoded, or over the byte ceiling (then data.retryable is false); or the record search answered 404.',
      recovery:
        'Call cern_opendata_list_files again in a minute; if it repeats, the portal is serving an error page or an oversized response, so read the same data on https://opendata.cern.ch instead.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const { limit, fragment: limitFragment } = applyLimit(
      ctx,
      'cern_opendata_list_files',
      input.limit,
      MAX_LIMIT,
    );
    startListEnrichment(ctx, limit);
    const indexKey = input.index ?? null;
    const differentCursor = (cursor: FilesCursor) =>
      ctx.fail(
        'invalid_cursor',
        `This cursor was issued for record ${oneLine(cursor.r)}${cursor.i ? ` index ${oneLine(cursor.i)}` : ''}, not for this recid and index.`,
        { recid: input.recid, index: indexKey },
      );

    let cursor: FilesCursor | undefined;
    if (input.cursor !== undefined) {
      cursor = decodeCursor(input.cursor);
      if (!cursor) {
        throw ctx.fail(
          'invalid_cursor',
          'The cursor does not decode; it is not a next_cursor this tool issued.',
          { recid: input.recid, index: indexKey },
        );
      }
      if (
        cursor.i !== indexKey ||
        (cursor.r !== input.recid && cursor.r !== recidAlias(input.recid)?.recid)
      ) {
        throw differentCursor(cursor);
      }
    }

    const service = getCernOpenDataService();
    const budget = service.startBudget();
    const recordNotFound = () =>
      ctx.fail('record_not_found', `No record has recid ${input.recid}.`, { recid: input.recid });

    /** Set in record scope only: the record-wide notices read it. */
    let manifest: CompactManifest | undefined;
    let record: RecordHead;
    let scopeFiles: CompactFile[];
    let indexes: CompactIndex[];
    if (indexKey === null) {
      manifest = (await service.getManifest(input.recid, budget, ctx)) ?? undefined;
      if (!manifest) throw recordNotFound();
      record = manifest;
      scopeFiles = manifest.files;
      indexes = manifest.indexes;
    } else {
      const lookup = await service.getIndex(input.recid, indexKey, budget, ctx);
      if (lookup.kind === 'record_not_found') throw recordNotFound();
      if (lookup.kind === 'index_not_found') {
        throw ctx.fail(
          'index_not_found',
          `Record ${input.recid} has no file index with key "${oneLine(indexKey)}".`,
          { recid: input.recid, index: indexKey },
        );
      }
      record = lookup.listing.record;
      scopeFiles = lookup.listing.index.files;
      indexes = [lookup.listing.index];
    }

    // Old cursors name the supplied alias. New ones name the verified canonical record.
    if (cursor && cursor.r !== input.recid && cursor.r !== record.recid) {
      throw differentCursor(cursor);
    }
    const indexCount = manifest?.indexes.length ?? 0;
    const total = indexCount + scopeFiles.length;
    const cursorOffset = cursor?.o ?? 0;
    // Older record cursors counted only files because the caller already received every index.
    const legacyRecordCursor =
      manifest !== undefined && cursor !== undefined && cursor.v === undefined;
    const cursorTotal = legacyRecordCursor ? scopeFiles.length : total;
    const cursorItem = legacyRecordCursor || indexCount === 0 ? 'file' : 'entry';
    if (cursorOffset > 0 && cursorOffset >= cursorTotal) {
      const inScope = countOf(
        cursorTotal,
        cursorItem,
        cursorItem === 'entry' ? 'entries' : undefined,
      );
      throw ctx.fail(
        'invalid_cursor',
        `The cursor points to ${cursorItem} ${cursorOffset + 1}, past the ${inScope} in scope.`,
        { recid: input.recid, index: indexKey, offset: cursorOffset, total: cursorTotal },
      );
    }

    const offset = legacyRecordCursor ? indexCount + cursorOffset : cursorOffset;
    const end = offset + limit;
    const pageIndexes = manifest ? indexes.slice(offset, end) : indexes;
    const pageFiles = scopeFiles.slice(
      Math.max(0, offset - indexCount),
      Math.max(0, end - indexCount),
    );
    const shown = pageFiles.length + (manifest ? pageIndexes.length : 0);
    const nextOffset = offset + shown;
    const hasMore = nextOffset < total;
    const portalUrl = recordUrl(record.recid);

    const fragments = limitFragment ? [limitFragment] : [];
    if (manifest && manifest.files.length === 0 && indexes.length > 0) {
      const indexed = indexes.reduce((sum, index) => sum + index.number_files, 0);
      fragments.push(
        `Files are grouped into ${countOf(indexes.length, 'file index', 'file indexes')} (${countOf(indexed, 'file')}); call cern_opendata_list_files with index set to one of the index keys to page its files, or fetch an index's uri_list_url for every XRootD URI at once.`,
      );
    }
    const onTape =
      scopeFiles.reduce((count, file) => count + Number(file.availability === 'on demand'), 0) +
      (manifest ? indexes.reduce((sum, index) => sum + (index.availability.on_demand ?? 0), 0) : 0);
    if (onTape > 0) {
      const [are, them] = onTape === 1 ? ['is', 'it'] : ['are', 'them'];
      fragments.push(
        `${countOf(onTape, 'file')} ${are} on tape (availability on demand); request ${them} on the record's portal page (${portalUrl}) before downloading.`,
      );
    }
    if (manifest && manifest.files.length === 0 && manifest.indexes.length === 0) {
      if (manifest.children.length > 0) {
        const named = manifest.children.slice(0, CHILDREN_NAMED).map(noticeValue).join(', ');
        const more = manifest.children.length > CHILDREN_NAMED ? ', …' : '';
        const which = manifest.children.length === 1 ? 'that recid' : 'one of those recids';
        fragments.push(
          `This record holds no files itself; its files sit in ${countOf(manifest.children.length, 'child record')} (${named}${more}). Call cern_opendata_list_files with ${which}.`,
        );
      } else if (manifest.number_files) {
        const stated = `${countOf(manifest.number_files, 'file')}${manifest.size === undefined ? '' : ` (${countOf(manifest.size, 'byte')})`}`;
        const [are, them, listsNone] =
          manifest.number_files === 1
            ? ['is', 'it', 'does not list it']
            : ['are', 'them', 'lists none of them'];
        fragments.push(
          manifest.availability === 'ondemand'
            ? `This record's ${stated} ${are} on tape (availability ondemand), and the portal's API does not list ${them}; request ${them} on the record's portal page (${portalUrl}) before downloading.`
            : `The record states ${stated}, but the portal's API ${listsNone}; check the record's portal page (${portalUrl}).`,
        );
      } else {
        fragments.push('This record has no files.');
      }
    }
    if (hasMore) {
      const entries = indexCount > 0 ? 'entries' : 'files';
      fragments.push(
        `Showing ${entries} ${offset + 1}–${nextOffset} of ${total}; call cern_opendata_list_files again with cursor set to next_cursor.`,
      );
    }

    finishListEnrichment(ctx, {
      shown,
      total,
      cap: limit,
      truncated: hasMore,
      notice: composeNotice(fragments),
    });

    return definedOnly<ListFilesOut>({
      recid: record.recid,
      title: record.title,
      availability: record.availability,
      availability_details: record.availability_details,
      scope: indexKey === null ? 'record' : 'index',
      indexes: pageIndexes.map((index) => toIndexOut(record.recid, index)),
      files: pageFiles.map((file) => toFileOut(record.recid, file)),
      children: manifest?.children ?? [],
      has_more: hasMore,
      next_cursor: hasMore
        ? encodeCursor({
            r: record.recid,
            i: indexKey,
            o: nextOffset,
            ...(manifest ? { v: 2 } : {}),
          })
        : undefined,
      portal_url: portalUrl,
    });
  },

  format: (result) => {
    const lines = [`## Files of record ${inline(result.recid)}: ${inlineOrNA(result.title)}`];
    const counts = result.availability_details
      ? ` (online files: ${inlineOrNA(result.availability_details.online)}, on-demand files: ${inlineOrNA(result.availability_details.on_demand)})`
      : '';
    lines.push(
      `**Scope:** ${result.scope} · **Availability:** ${inlineOrNA(result.availability)}${counts}`,
      `**Portal:** ${printUrl(result.portal_url)}`,
    );
    if (result.children.length > 0) {
      lines.push(`**Child records:** ${result.children.map(inline).join(', ')}`);
    }

    if (result.indexes.length > 0) {
      lines.push('', `### File indexes (${result.indexes.length})`);
      for (const index of result.indexes) {
        lines.push(
          `- **${inline(index.key)}**: ${countOf(index.number_files, 'file')}, ${countOf(index.size_in_bytes, 'byte')}, online ${inlineOrNA(index.availability.online)}, on demand ${inlineOrNA(index.availability.on_demand)}`,
          `  - Description: ${index.description ? inline(index.description) : NOT_AVAILABLE}`,
          `  - URI list: ${printUrl(index.uri_list_url)}`,
          `  - JSON: ${printUrl(index.json_url)}`,
        );
      }
    }

    lines.push('', `### Files (${result.files.length} on this page)`);
    if (result.files.length === 0) {
      lines.push('No files on this page.');
    } else {
      lines.push(
        '| Key | Filename | Size (bytes) | Checksum | Availability | XRootD URI | HTTPS URL |',
        '|:----|:---------|-------------:|:---------|:-------------|:-----------|:----------|',
      );
      for (const file of result.files) {
        lines.push(
          `| ${inlineOrNA(file.key)} | ${inlineOrNA(file.filename)} | ${file.size_in_bytes} | ${inlineOrNA(file.checksum)} | ${inlineOrNA(file.availability)} | ${printUrl(file.xrootd_uri)} | ${file.https_url ? printUrl(file.https_url) : NOT_AVAILABLE} |`,
        );
      }
    }
    lines.push(
      '',
      `**More ${result.scope === 'record' ? 'entries' : 'files'}:** ${result.has_more ? 'yes' : 'no'}${result.next_cursor ? ` · **next_cursor:** \`${result.next_cursor}\`` : ''}`,
    );
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
