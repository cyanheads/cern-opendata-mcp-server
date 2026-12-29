/**
 * @fileoverview Join retained CMS runs to the corresponding luminosity record.
 * @module mcp-server/tools/cms-luminosity
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { CernOpenDataService } from '@/services/cern-opendata/cern-opendata-service.js';
import type { LuminosityTable } from '@/services/cern-opendata/luminosity-table.js';
import { recordUrl } from '@/services/cern-opendata/normalize.js';
import { noticeValue } from '@/services/cern-opendata/text.js';
import type { Budget, ValidatedRunList } from '@/services/cern-opendata/types.js';

const meter = z.enum(['composite', 'pxl', 'hfoc']).describe('CMS luminometer or composite.');
type Source = { recid: string; files: [z.infer<typeof meter>, string][] };

/**
 * CMS-Luminosity-Information links each table to a specific full list.
 * A period alone can match incompatible reconstruction passes or variants.
 */
const sources = new Map<string, Source>([
  ['1000', { recid: '1050', files: [['hfoc', '2010lumi.txt']] }],
  [
    '1001',
    {
      recid: '1053',
      files: [
        ['pxl', '2011lumi_pxl.txt'],
        ['hfoc', '2011lumi_hfoc.txt'],
      ],
    },
  ],
  [
    '1002',
    {
      recid: '1054',
      files: [
        ['pxl', '2012lumi_pxl.txt'],
        ['hfoc', '2012lumi_hfoc.txt'],
      ],
    },
  ],
  ['14210', { recid: '1055', files: [['composite', '2015lumi.txt']] }],
  ['14212', { recid: '1058', files: [['composite', 'Run2015Elumi.txt']] }],
  ['14216', { recid: '1056', files: [['hfoc', 'HIRun2013lumi.txt']] }],
  ['14218', { recid: '1057', files: [['hfoc', 'Run2013Alumi.txt']] }],
  ['14220', { recid: '1059', files: [['composite', '2016lumi.txt']] }],
]);

/** Separate totals per published table, before the page cut. */
export const LuminositySchema = z
  .object({
    recid: z.string().describe('Luminosity record.'),
    portal_url: z.string().describe('Record URL.'),
    tables: z
      .array(
        z
          .object({
            luminometer: meter,
            recorded_pb: z
              .number()
              .optional()
              .describe(
                'Recorded pb⁻¹ before prescales. With full coverage, an upper bound for prescaled triggers.',
              ),
            delivered_pb: z.number().optional().describe('Delivered pb⁻¹ for covered runs.'),
            runs_covered: z.number().describe('Runs with rows.'),
            runs_missing: z
              .array(z.number().describe('Run number.'))
              .describe('Selected runs without rows.'),
            lumi_sections_covered: z.number().describe('Sum of nls for covered runs.'),
            file_key: z.string().describe('Table filename.'),
            https_url: z.string().describe('Table URL.'),
          })
          .describe('One independent total.'),
      )
      .describe('Never add luminometers.'),
  })
  .describe('Integrated luminosity before limit. Amounts absent without coverage.');

type Run = { run: number; lumi_sections: number };
function sumRows(table: LuminosityTable, runs: readonly Run[]) {
  const missing: number[] = [];
  let recorded = 0;
  let delivered = 0;
  let sections = 0;
  for (const { run, lumi_sections } of runs) {
    const row = table.rows.get(run);
    if (!row) {
      missing.push(run);
      continue;
    }
    if (row.nls > lumi_sections) return;
    recorded += row.recorded;
    delivered += row.delivered;
    sections += row.nls;
  }
  if (!Number.isSafeInteger(recorded) || !Number.isSafeInteger(delivered)) return;
  return {
    runs_covered: runs.length - missing.length,
    runs_missing: missing,
    lumi_sections_covered: sections,
    ...(sections
      ? { recorded_pb: recorded / table.unitsPerPb, delivered_pb: delivered / table.unitsPerPb }
      : {}),
  };
}

/** Best-effort table reads share the run-list deadline. Caller cancellation and programmer errors propagate. */
export async function cmsLuminosity(
  service: CernOpenDataService,
  budget: Budget,
  ctx: Context,
  list: ValidatedRunList,
  runs: readonly Run[],
  notices: string[],
): Promise<z.infer<typeof LuminositySchema> | undefined> {
  if (!runs.length) return;
  const source = list.variant === 'full' ? sources.get(list.recid) : undefined;
  if (!source) {
    notices.push(
      `No per-run luminosity table is available for list ${noticeValue(list.recid)} (${list.variant}).`,
    );
    return;
  }
  const { recid, files } = source;
  const portal_url = recordUrl(recid);
  const results = await Promise.all(
    files.map(async ([luminometer, file_key]) => {
      try {
        const table = await service.getLuminosityTable(recid, file_key, budget, ctx);
        const totals = sumRows(table, runs);
        return { file_key, luminometer, totals };
      } catch (error) {
        if (
          ctx.signal.aborted ||
          !(error instanceof McpError) ||
          (error.code !== JsonRpcErrorCode.Timeout &&
            error.code !== JsonRpcErrorCode.ServiceUnavailable &&
            error.code !== JsonRpcErrorCode.RateLimited)
        )
          throw error;
        return { file_key, luminometer, totals: undefined };
      }
    }),
  );
  ctx.signal.throwIfAborted();
  const certified = runs.reduce((sum, run) => sum + run.lumi_sections, 0);
  const tables = results.flatMap(({ file_key, luminometer, totals }) => {
    if (!totals) {
      notices.push(
        `Could not read ${file_key} for this selection. Check CMS record ${recid} for luminosity.`,
      );
      return [];
    }
    if (totals.lumi_sections_covered < certified)
      notices.push(
        `${file_key} covers ${totals.lumi_sections_covered} of ${certified} certified luminosity sections. Coverage is incomplete.`,
      );
    return [{ luminometer, file_key, https_url: `${portal_url}/files/${file_key}`, ...totals }];
  });
  if (!tables.length) return;
  if (files.length > 1)
    notices.push(
      'Use pxl and hfoc separately. Per-run totals cannot apply the CMS fallback from pxl to hfoc per luminosity section.',
    );
  return { recid, portal_url, tables };
}
