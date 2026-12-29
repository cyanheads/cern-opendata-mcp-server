/**
 * @fileoverview cern_opendata_get_validated_runs — return a CMS validated-run
 * (good-run) list: run → luminosity-section ranges, selected by a list recid,
 * a collision dataset recid or a run period, in the full or muons-only
 * variant. Lists come from the cached `CMS-Validated-Runs` collection and are
 * selected locally (Decision 17); only a single match reads the list file.
 * @module mcp-server/tools/definitions/get-validated-runs.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getCernOpenDataService } from '@/services/cern-opendata/cern-opendata-service.js';
import {
  definedOnly,
  recordUrl,
  str,
  strList,
  twinOf,
} from '@/services/cern-opendata/normalize.js';
import {
  countOf,
  inline,
  inlineList,
  inlineOrNA,
  NOT_AVAILABLE,
  noticeList,
  noticeValue,
  oneLine,
  printUrl,
} from '@/services/cern-opendata/text.js';
import type {
  RawMetadata,
  RunList,
  RunListVariant,
  ValidatedRunList,
} from '@/services/cern-opendata/types.js';
import { normalizeDashes } from '@/services/cern-opendata/typography.js';
import { cmsLuminosity, LuminositySchema } from '../cms-luminosity.js';
import {
  applyLimit,
  composeNotice,
  finishListEnrichment,
  listEnrichment,
  startListEnrichment,
} from '../enrichment.js';
import { blankAsUnset, limitInput, recidInput } from '../inputs.js';

/** The most runs one call returns; a larger limit is served at it. */
const MAX_LIMIT = 2000;

const OTHER_VARIANT: Record<RunListVariant, RunListVariant> = {
  full: 'muons_only',
  muons_only: 'full',
};

function periodKey(period: string): string {
  return normalizeDashes(period)
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

/** Return the collection spelling, including the optional Run prefix when present. */
function periodIn(list: ValidatedRunList, period: string): string | undefined {
  const key = periodKey(period);
  return list.run_periods.find((p) => {
    const candidate = periodKey(p);
    return candidate === key || candidate === `run${key}`;
  });
}

/** Inside this span a run must be both listed and certified. */
function datasetRuns(runNumbers: unknown) {
  const members = new Set<number>();
  let first = Infinity;
  let last = -Infinity;
  for (const value of strList(runNumbers) ?? []) {
    if (!/^\d+$/.test(value)) continue;
    const run = Number(value);
    members.add(run);
    first = Math.min(first, run);
    last = Math.max(last, run);
  }
  return members.size ? { members, first, last } : undefined;
}

/**
 * The fragment for a dataset recid with exactly one bound set, when runs
 * inside run_bounds lie outside the dataset's first–last run: how many, and
 * the bounds that keep to the dataset (run_bounds overlapped with its range),
 * or the call without bounds when the two do not overlap.
 */
function outsideDatasetRange(
  { outside, total }: { outside: number; total: number },
  range: { first: number; last: number },
  bounds: { max: number | undefined; min: number | undefined },
  recid: string,
): string | undefined {
  if (outside === 0) return undefined;
  const lo = Math.max(bounds.min ?? range.first, range.first);
  const hi = Math.min(bounds.max ?? range.last, range.last);
  const advice =
    lo <= hi
      ? `Set run_min to ${lo} and run_max to ${hi} to keep to the dataset.`
      : `Call cern_opendata_get_validated_runs with recid ${recid} and no run bounds for the dataset's runs.`;
  return `${outside} of ${total} runs ${outside === 1 ? 'is' : 'are'} outside ${range.first}–${range.last}, the first and last run record ${recid} lists. ${advice}`;
}

/** Whether the list covers a period outside the supplied periods. */
function spansBeyond(list: ValidatedRunList, periods: readonly string[] | undefined): boolean {
  const own = new Set(periods?.map(periodKey));
  return list.run_periods.some((period) => {
    const key = periodKey(period);
    return !own.has(key) && !(key.startsWith('run') && own.has(key.slice(3)));
  });
}

/** Which selector the call uses; exactly one of `recid` and `run_period` is required. */
function selectionOf(
  recid: string | undefined,
  runPeriod: string | undefined,
):
  | { kind: 'recid'; recid: string }
  | { kind: 'run_period'; runPeriod: string }
  | 'missing'
  | 'conflicting' {
  if (recid !== undefined && runPeriod !== undefined) return 'conflicting';
  if (recid !== undefined) return { kind: 'recid', recid };
  if (runPeriod !== undefined) return { kind: 'run_period', runPeriod };
  return 'missing';
}

function uniqueByRecid(lists: readonly ValidatedRunList[]): ValidatedRunList[] {
  return lists.filter((list, i) => lists.findIndex((other) => other.recid === list.recid) === i);
}

/** The run period a CMS dataset path's era begins with: `/ZeroBias/Run2017E-v1/RAW` gives Run2017E. */
const PATH_ERA_PERIOD = /^\/[^/]+\/((?:HI)?Run\d{4}[A-Z]?)(?=[-_/])/;

const isCmsCollision = (meta: RawMetadata): boolean =>
  (strList(meta.experiment) ?? []).includes('CMS') &&
  meta.type?.primary === 'Dataset' &&
  (strList(meta.type.secondary) ?? []).includes('Collision');

/**
 * The `no_validated_runs` message, data and recovery for a dataset that links
 * no list of the collection. Lists exist for CMS collision data only, so any
 * other record keeps that explanation. A CMS collision dataset is told about
 * its run periods (stated, else the one its dataset path's era names): a
 * period the collection holds a list for is named for a `run_period` call;
 * otherwise no published list covers it. A `run_period` call it routes to
 * carries the caller's `variant`, when one was given.
 */
function unlinkedDataset(
  recid: string,
  meta: RawMetadata,
  lists: readonly ValidatedRunList[],
  variant: RunListVariant | undefined,
): { data: Record<string, unknown>; message: string } {
  if (!isCmsCollision(meta)) {
    return {
      message: `Record ${recid} links no validated-run list; lists exist for CMS collision data only, so simulated, non-CMS and non-collision records have none.`,
      data: { recid },
    };
  }
  const stated = strList(meta.run_period);
  const fromPath = PATH_ERA_PERIOD.exec(str(meta.title)?.trim() ?? '')?.[1];
  const periods = stated ?? (fromPath ? [fromPath] : []);
  const data = stated ? { recid, run_period: stated } : { recid };
  const toReference =
    'Call cern_opendata_list_reference with topic run_periods for the periods that have lists';
  const withVariant = variant ? ` and variant ${variant}` : '';
  if (periods.length === 0) {
    const hint = `${toReference}, then call cern_opendata_get_validated_runs with run_period${withVariant}.`;
    return {
      message: `Record ${recid} is CMS collision data but states no run period and links no validated-run list. ${hint}`,
      data: { ...data, recovery: { hint } },
    };
  }
  const from = `${periods.length === 1 ? 'run period' : 'run periods'} ${noticeList(periods)}${stated ? '' : ', which its dataset path names'}`;
  const covered = [
    ...new Set(periods.flatMap((period) => lists.flatMap((list) => periodIn(list, period) ?? []))),
  ];
  const [only, ...more] = covered;
  if (only === undefined) {
    const hint = `${toReference}.`;
    return {
      message: `Record ${recid} is CMS collision data from ${from}; no published validated-run list covers ${periods.length === 1 ? 'it' : 'them'}. ${hint}`,
      data: { ...data, recovery: { hint } },
    };
  }
  const holds =
    more.length > 0
      ? `lists for ${noticeList(covered)}`
      : periods.length === 1
        ? 'a list for that run period'
        : `a list for ${noticeValue(only)}`;
  const hint =
    more.length > 0
      ? `Call cern_opendata_get_validated_runs with run_period set to one of them${withVariant}.`
      : `Call cern_opendata_get_validated_runs with run_period ${noticeValue(only)}${withVariant}.`;
  return {
    message: `Record ${recid} is CMS collision data from ${from}${stated ? '' : ','} and links no validated-run list, but the collection holds ${holds}. ${hint}`,
    data: { ...data, recovery: { hint } },
  };
}

/** Runs ascending, each with its lumi-section count and ranges. */
function toRuns(runList: RunList) {
  return Object.entries(runList)
    .map(([run, ranges]) => ({
      run: Number(run),
      lumi_sections: ranges.reduce((sum, [first, last]) => sum + (last - first + 1), 0),
      lumi_ranges: ranges.map(([first, last]) => ({ first, last })),
    }))
    .sort((a, b) => a.run - b.run);
}

const MatchedListSchema = z
  .object({
    recid: z.string().describe('Recid of the validated-run list record.'),
    title: z.string().describe('List title; names the reconstruction pass and certification file.'),
    variant: z
      .enum(['full', 'muons_only'])
      .describe('full: every detector certified; muons_only: certified for muon physics only.'),
    run_periods: z
      .array(z.string().describe('One run period.'))
      .describe('Run periods the list covers, such as Run2012B.'),
    collision_energy: z.string().optional().describe('Collision energy, when the list states it.'),
  })
  .describe('One validated-run list the selector matched.');

const SelectedListSchema = z
  .object({
    recid: z.string().describe('Recid of the selected list record.'),
    title: z.string().describe('List title.'),
    file_key: z.string().describe('File key of the good-run list JSON.'),
    variant: z.enum(['full', 'muons_only']).describe('full or muons_only.'),
    run_periods: z
      .array(z.string().describe('One run period.'))
      .describe('Run periods the list covers.'),
    collision_energy: z.string().optional().describe('Collision energy, when the list states it.'),
    https_url: z.string().describe('HTTPS download URL of the whole list file (JSON).'),
    xrootd_uri: z.string().optional().describe('XRootD URI of the list file, when listed.'),
    portal_url: z.string().describe('The list record page on the portal.'),
  })
  .describe('The list whose runs are returned.');

const RunSchema = z
  .object({
    run: z.number().describe('Run number.'),
    lumi_sections: z.number().describe('Luminosity sections certified good in this run.'),
    lumi_ranges: z
      .array(
        z
          .object({
            first: z.number().describe('First luminosity section, inclusive.'),
            last: z.number().describe('Last luminosity section, inclusive.'),
          })
          .describe('One certified luminosity-section range.'),
      )
      .describe('Certified luminosity-section ranges, as listed.'),
  })
  .describe('One certified run.');

const GetValidatedRunsOutput = z.object({
  matched_lists: z
    .array(MatchedListSchema)
    .describe(
      'All selector matches in the requested variant. If several, none was read: call again with one recid.',
    ),
  list: SelectedListSchema.optional().describe('The selected list, when exactly one matched.'),
  dataset: z
    .object({
      recid: z.string().describe('Recid of the dataset.'),
      title: z.string().optional().describe('Dataset title.'),
      run_period: z
        .array(z.string().describe('One run period.'))
        .optional()
        .describe('Run periods the dataset covers.'),
    })
    .optional()
    .describe('The dataset, when recid named a dataset rather than a list.'),
  summary: z
    .object({
      run_count: z.number().describe('Runs in the whole list.'),
      lumi_section_count: z.number().describe('Luminosity sections in the whole list.'),
      first_run: z.number().optional().describe('Lowest run in the list.'),
      last_run: z.number().optional().describe('Highest run in the list.'),
    })
    .optional()
    .describe('The whole selected list, before run_bounds.'),
  run_bounds: z
    .object({
      run_min: z.number().optional().describe('Lowest run returned, inclusive; absent when unset.'),
      run_max: z
        .number()
        .optional()
        .describe('Highest run returned, inclusive; absent when unset.'),
      source: z
        .enum(['input', 'dataset'])
        .describe(
          'input: supplied run_min/run_max; dataset: both default to its first/last listed run.',
        ),
    })
    .optional()
    .describe('Run filter range; absent when unbounded.'),
  selection: z
    .object({
      run_count: z.number().describe('Selected runs inside run_bounds.'),
      lumi_section_count: z.number().describe('Luminosity sections in those runs.'),
      first_run: z.number().optional().describe('Lowest selected run.'),
      last_run: z.number().optional().describe('Highest selected run.'),
    })
    .optional()
    .describe('Retained runs before limit, present with run_bounds.'),
  luminosity: LuminositySchema.optional(),
  runs: z
    .array(RunSchema)
    .describe('Selected runs ascending, capped at limit. Empty without a unique list.'),
});

type GetValidatedRunsOut = z.infer<typeof GetValidatedRunsOutput>;
type DatasetOut = NonNullable<GetValidatedRunsOut['dataset']>;
type RunTotals = NonNullable<GetValidatedRunsOut['summary' | 'selection']>;

/** Count, luminosity-section total, and lowest and highest run of ascending `runs`; no first or last run when empty. */
function totalsOf(runs: readonly { lumi_sections: number; run: number }[]): RunTotals {
  return definedOnly<RunTotals>({
    run_count: runs.length,
    lumi_section_count: runs.reduce((sum, run) => sum + run.lumi_sections, 0),
    first_run: runs[0]?.run,
    last_run: runs.at(-1)?.run,
  });
}

function toMatched(list: ValidatedRunList): z.infer<typeof MatchedListSchema> {
  return definedOnly<z.infer<typeof MatchedListSchema>>({
    recid: list.recid,
    title: list.title,
    variant: list.variant,
    run_periods: list.run_periods,
    collision_energy: list.collision_energy,
  });
}

function toSelected(list: ValidatedRunList): z.infer<typeof SelectedListSchema> {
  return definedOnly<z.infer<typeof SelectedListSchema>>({
    recid: list.recid,
    title: list.title,
    file_key: list.file_key,
    variant: list.variant,
    run_periods: list.run_periods,
    collision_energy: list.collision_energy,
    https_url: `${recordUrl(list.recid)}/files/${encodeURIComponent(list.file_key)}`,
    xrootd_uri: list.xrootd_uri,
    portal_url: recordUrl(list.recid),
  });
}

export const getValidatedRuns = tool('cern_opendata_get_validated_runs', {
  title: 'Get CMS Validated Runs',
  description:
    'Get certified CMS runs, their good luminosity sections, integrated luminosity where published and the list download URL. Give a collision dataset or list recid, or a run_period such as Run2012B. A list may span several periods. Within a dataset’s first and last listed runs, only listed runs qualify, even with explicit bounds. Choose full or muons-only validation.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    recid: blankAsUnset(recidInput().optional()).describe(
      'A CMS collision dataset recid (its linked list is used) or a validated-run list recid (used as named): up to 12 digits, optionally after a lowercase experiment prefix (cms-93956). Give this or run_period.',
    ),
    run_period: blankAsUnset(
      z.preprocess(
        (value) => (typeof value === 'string' ? value.trim() : value),
        z.string().max(40).optional(),
      ),
    ).describe(
      'CMS run period. Matching ignores case, whitespace, hyphens, dashes, minus signs and underscores. Run 2012B and 2012B both match Run2012B. Give this or recid. cern_opendata_list_reference with topic run_periods lists the periods.',
    ),
    variant: blankAsUnset(z.enum(['full', 'muons_only']).optional()).describe(
      'full (every detector certified) or muons_only (certified for muon physics). Omitted: a list recid is used as named; a dataset recid or run_period selects full.',
    ),
    run_min: blankAsUnset(z.number().int().min(1).optional()).describe(
      'Lowest run to return, inclusive. With a dataset recid and neither bound set, run_min and run_max default to the first and last run the dataset lists; one bound alone leaves the other side open. run_bounds echoes the range applied.',
    ),
    run_max: blankAsUnset(z.number().int().min(1).optional()).describe(
      'Highest run to return, inclusive. Defaults with run_min for a dataset recid when neither is set.',
    ),
    limit: limitInput(200, MAX_LIMIT, 'Runs to return'),
  }),
  output: GetValidatedRunsOutput,
  enrichment: listEnrichment('Runs after bounds and dataset filtering.'),
  errors: [
    {
      reason: 'missing_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither recid nor run_period was given.',
      recovery:
        'Call cern_opendata_get_validated_runs again with recid (a CMS collision dataset or a validated-run list) or run_period (for example Run2012B); cern_opendata_list_reference with topic run_periods lists the periods.',
      severity: 'notice',
    },
    {
      reason: 'conflicting_selectors',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Both recid and run_period were given.',
      recovery:
        'Call cern_opendata_get_validated_runs again with only recid or only run_period, not both.',
      severity: 'notice',
    },
    {
      reason: 'invalid_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'run_min is above run_max.',
      recovery:
        'Set run_min at or below run_max, then call cern_opendata_get_validated_runs again.',
      severity: 'notice',
    },
    {
      reason: 'record_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'recid is not a validated-run list and no record has it.',
      recovery:
        "Call cern_opendata_search_records with experiment CMS and type Dataset::Collision to find the dataset's recid, then call cern_opendata_get_validated_runs with it.",
      severity: 'notice',
    },
    {
      reason: 'no_validated_runs',
      code: JsonRpcErrorCode.NotFound,
      when: 'No list matches: the record links none (a simulated, non-CMS or non-collision record; or CMS collision data whose run period no published list covers, or which links none although the collection holds a list for its period), the run period has no list, or the variant has no list for it. The message names which case applied.',
      recovery:
        'Call cern_opendata_list_reference with topic run_periods for the periods that have lists, then call cern_opendata_get_validated_runs with one of them as run_period, or with variant full when no muons-only list exists. A record whose run period has no list has no good-run list to read.',
      severity: 'notice',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The portal answered 429, a rate limit prevented a timely start, or the wait for a request slot expired. data.retryAfter is set.',
      recovery:
        'Wait the retryAfter seconds given in this error (the portal allows 60 requests a minute per IP), then call cern_opendata_get_validated_runs again with the same arguments.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unreadable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The portal answered with a body the server could not read: not JSON, missing the expected envelope, or over the byte ceiling (then data.retryable is false). Also raised when a search answers 404, and when a list file the collection names answers 404.',
      recovery:
        'Call cern_opendata_get_validated_runs again in a minute; if it repeats, the portal is serving an error page or an oversized response, so read the same data on https://opendata.cern.ch instead.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const { limit, fragment: limitFragment } = applyLimit(
      ctx,
      'cern_opendata_get_validated_runs',
      input.limit,
      MAX_LIMIT,
    );
    startListEnrichment(ctx, limit);
    const { recid, run_period: runPeriod, run_min: runMin, run_max: runMax } = input;
    const selection = selectionOf(recid, runPeriod);
    if (selection === 'missing') {
      throw ctx.fail(
        'missing_selector',
        'Give recid or run_period to select a validated-run list.',
      );
    }
    if (selection === 'conflicting') {
      throw ctx.fail(
        'conflicting_selectors',
        `Both recid ${recid} and run_period ${oneLine(String(runPeriod))} were given; they select lists differently.`,
        { recid, run_period: runPeriod },
      );
    }
    if (runMin !== undefined && runMax !== undefined && runMin > runMax) {
      throw ctx.fail('invalid_range', `run_min ${runMin} is above run_max ${runMax}.`, {
        run_min: runMin,
        run_max: runMax,
      });
    }

    const service = getCernOpenDataService();
    const budget = service.startBudget();
    const lists = await service.getValidatedRunLists(budget, ctx);
    const variant = input.variant ?? 'full';
    const fragments = limitFragment ? [limitFragment] : [];
    let candidates: ValidatedRunList[];
    let selector: string;
    let dataset: DatasetOut | undefined;
    let datasetRange: ReturnType<typeof datasetRuns>;

    if (selection.kind === 'run_period') {
      const { runPeriod } = selection;
      const spellings = lists.map((list) => periodIn(list, runPeriod));
      const canonical = spellings.find((spelling) => spelling !== undefined);
      if (canonical === undefined) {
        throw ctx.fail(
          'no_validated_runs',
          `No CMS validated-run list covers run period ${oneLine(runPeriod)}.`,
          { run_period: runPeriod },
        );
      }
      selector = `run period ${noticeValue(canonical)}`;
      candidates = lists.filter(
        (list, i) => spellings[i] !== undefined && list.variant === variant,
      );
      if (candidates.length === 0) {
        throw ctx.fail(
          'no_validated_runs',
          `Run period ${noticeValue(canonical)} has validated-run lists only in the ${OTHER_VARIANT[variant]} variant, none in ${variant}.`,
          { run_period: runPeriod, variant },
        );
      }
    } else {
      const { recid: selectedRecid } = selection;
      const exactList = lists.find((list) => list.recid === selectedRecid);
      const hit = exactList ? null : await service.findRecord(selectedRecid, budget, ctx);
      const named = exactList ?? lists.find((list) => list.recid === hit?.recid);
      if (named) {
        selector = `list ${noticeValue(named.recid)}`;
        if (input.variant === undefined || input.variant === named.variant) {
          candidates = [named];
        } else {
          const twin = twinOf(named, lists);
          if (!twin) {
            throw ctx.fail(
              'no_validated_runs',
              `List ${noticeValue(named.recid)} is the ${named.variant} variant and has no ${input.variant} twin.`,
              { recid: named.recid, variant: input.variant },
            );
          }
          candidates = [twin];
          fragments.push(
            `List ${noticeValue(named.recid)} is the ${named.variant} variant; its ${twin.variant} twin ${noticeValue(twin.recid)} is returned because variant was set. Call cern_opendata_get_validated_runs with recid ${noticeValue(named.recid)} and no variant for the list as named.`,
          );
        }
      } else {
        if (!hit) {
          throw ctx.fail('record_not_found', `No record has recid ${selectedRecid}.`, {
            recid: selectedRecid,
          });
        }
        const { recid: datasetRecid, metadata: meta } = hit;
        selector = `record ${datasetRecid}`;
        dataset = definedOnly<DatasetOut>({
          recid: datasetRecid,
          title: str(meta.title),
          run_period: strList(meta.run_period),
        });
        datasetRange = datasetRuns(meta.run_numbers);
        const linkedRecids = new Set(
          [...(meta.abstract?.links ?? []), ...(meta.note?.links ?? [])].flatMap(
            (link) => str(link?.recid) ?? [],
          ),
        );
        const linked = lists.filter((list) => linkedRecids.has(list.recid));
        if (linked.length === 0) {
          const { message, data } = unlinkedDataset(datasetRecid, meta, lists, input.variant);
          throw ctx.fail('no_validated_runs', message, data);
        }
        candidates = uniqueByRecid(
          linked.flatMap((list) =>
            list.variant === variant ? [list] : (twinOf(list, lists) ?? []),
          ),
        );
        if (candidates.length === 0) {
          const recids = linked.map((list) => noticeValue(list.recid)).join(', ');
          throw ctx.fail(
            'no_validated_runs',
            linked.length === 1
              ? `Record ${datasetRecid} links validated-run list ${recids} in the ${OTHER_VARIANT[variant]} variant, and it has no ${variant} twin.`
              : `Record ${datasetRecid} links validated-run lists ${recids} in the ${OTHER_VARIANT[variant]} variant, and none has a ${variant} twin.`,
            { recid: datasetRecid, variant },
          );
        }
      }
    }

    const matchedLists = candidates.map(toMatched);
    const [selected] = candidates;
    if (candidates.length > 1 || !selected) {
      fragments.push(
        `${candidates.length} validated-run lists match ${selector} (variant ${variant}): ${candidates.map((list) => `${noticeValue(list.recid)} — ${noticeValue(list.title)}`).join(', ')}. Call cern_opendata_get_validated_runs again with recid set to one of them; they differ by reconstruction pass and intended use, as their titles state.`,
      );
      finishListEnrichment(ctx, {
        shown: 0,
        total: 0,
        cap: limit,
        truncated: false,
        notice: composeNotice(fragments),
      });
      return definedOnly<GetValidatedRunsOut>({
        matched_lists: matchedLists,
        list: undefined,
        dataset,
        summary: undefined,
        run_bounds: undefined,
        selection: undefined,
        luminosity: undefined,
        runs: [],
      });
    }

    const allRuns = toRuns(
      await service.getRunList(
        selected.recid,
        selected.file_key,
        budget,
        ctx,
        selected.file_version,
      ),
    );
    const firstRun = allRuns[0]?.run;
    const lastRun = allRuns.at(-1)?.run;
    const unbounded = runMin === undefined && runMax === undefined;
    const defaulted = unbounded ? datasetRange : undefined;
    const boundMin = runMin ?? defaulted?.first;
    const boundMax = runMax ?? defaulted?.last;
    let excluded = 0;
    let outside = 0;
    const inRange = allRuns.filter(({ run }) => {
      if ((boundMin !== undefined && run < boundMin) || (boundMax !== undefined && run > boundMax))
        return false;
      if (!datasetRange) return true;
      if (run < datasetRange.first || run > datasetRange.last) {
        outside++;
        return true;
      }
      if (datasetRange.members.has(run)) return true;
      excluded++;
      return false;
    });
    const runs = inRange.slice(0, limit);
    const next = inRange[limit];

    const listRecid = noticeValue(selected.recid);
    const selectedPeriod =
      selection.kind === 'run_period' ? periodIn(selected, selection.runPeriod) : undefined;
    if (selectedPeriod !== undefined && spansBeyond(selected, [selectedPeriod])) {
      let scope = 'No run bounds were applied.';
      if (runMin !== undefined && runMax !== undefined) {
        scope = `Runs are filtered from ${runMin} through ${runMax}.`;
      } else if (runMin !== undefined) {
        scope = `Runs are filtered from ${runMin} onward.`;
      } else if (runMax !== undefined) {
        scope = `Runs are filtered through ${runMax}.`;
      }
      fragments.push(
        `Run period ${noticeValue(selectedPeriod)} selected list ${listRecid}, which covers ${noticeList(selected.run_periods)}. ${scope} To narrow to a specific period, use a dataset recid from that period or set both run_min and run_max.`,
      );
    } else if (dataset && defaulted) {
      fragments.push(
        `Runs are limited to ${defaulted.first}–${defaulted.last}, the first and last run record ${dataset.recid} lists; list ${listRecid} covers ${noticeList(selected.run_periods)}. For the whole list, call cern_opendata_get_validated_runs with recid ${listRecid}.`,
      );
    } else if (dataset && unbounded && spansBeyond(selected, dataset.run_period)) {
      fragments.push(
        dataset.run_period
          ? `Record ${dataset.recid} lists no run numbers, so the runs span list ${listRecid}'s whole run periods (${noticeList(selected.run_periods)}), not only the dataset's ${noticeList(dataset.run_period)}; set run_min and run_max to narrow them.`
          : `Record ${dataset.recid} lists no run numbers or run period, so the runs span list ${listRecid}'s whole run periods (${noticeList(selected.run_periods)}); set run_min and run_max to narrow them.`,
      );
    } else if (dataset && datasetRange && (runMin === undefined) !== (runMax === undefined)) {
      const notice = outsideDatasetRange(
        { outside, total: inRange.length },
        datasetRange,
        { min: runMin, max: runMax },
        dataset.recid,
      );
      if (notice) fragments.push(notice);
    }
    if (excluded && dataset) {
      if (!inRange.length && defaulted)
        fragments.push(
          `List ${listRecid} certifies none of the runs record ${dataset.recid} lists.`,
        );
      fragments.push(
        `Excluded ${countOf(excluded, 'certified run')} within the dataset range that record ${dataset.recid} does not list.`,
      );
      if (!defaulted)
        fragments.push(
          `Use list recid ${listRecid} with these bounds to include all certified runs.`,
        );
    } else if (allRuns.length === 0) {
      fragments.push(`List ${listRecid} certifies no runs.`);
    } else if (inRange.length === 0) {
      // A run filter leaves nothing only when a bound is set; one bound alone names its open side.
      const span =
        boundMax === undefined
          ? `at or above ${boundMin}`
          : boundMin === undefined
            ? `at or below ${boundMax}`
            : `in ${boundMin}–${boundMax}`;
      fragments.push(
        `No run of list ${listRecid} falls ${span}; the list covers runs ${firstRun}–${lastRun}.`,
      );
    }
    if (next) {
      const keepMax = boundMax === undefined ? '' : ` and run_max set to ${boundMax}`;
      fragments.push(
        `Showing ${runs.length} of ${inRange.length} runs; call cern_opendata_get_validated_runs again with run_min set to ${next.run}${keepMax}, or download the whole list from list.https_url.`,
      );
    }

    const luminosity = await cmsLuminosity(service, budget, ctx, selected, inRange, fragments);
    finishListEnrichment(ctx, {
      shown: runs.length,
      total: inRange.length,
      cap: limit,
      truncated: next !== undefined,
      notice: composeNotice(fragments),
    });

    const runBounds =
      boundMin === undefined && boundMax === undefined
        ? undefined
        : definedOnly<NonNullable<GetValidatedRunsOut['run_bounds']>>({
            run_min: boundMin,
            run_max: boundMax,
            source: defaulted ? 'dataset' : 'input',
          });
    return definedOnly<GetValidatedRunsOut>({
      matched_lists: matchedLists,
      list: toSelected(selected),
      dataset,
      summary: totalsOf(allRuns),
      run_bounds: runBounds,
      selection: runBounds && totalsOf(inRange),
      luminosity,
      runs,
    });
  },

  format: (result) => {
    const lines: string[] = [];
    const { list, dataset, summary } = result;
    lines.push(
      list
        ? `## Validated runs: list ${inline(list.recid)} (${list.variant})`
        : `## Validated-run lists (${result.matched_lists.length} matched)`,
    );
    if (dataset) {
      lines.push(
        `**Dataset:** ${inline(dataset.recid)}: ${inlineOrNA(dataset.title)} · **Run periods:** ${inlineList(dataset.run_period)}`,
      );
    }

    lines.push(
      '',
      `### Matched lists (${result.matched_lists.length})`,
      '| Recid | Variant | Run periods | Collision energy | Title |',
      '|:------|:--------|:------------|:-----------------|:------|',
      ...result.matched_lists.map(
        (matched) =>
          `| ${inline(matched.recid)} | ${matched.variant} | ${inlineList(matched.run_periods)} | ${inlineOrNA(matched.collision_energy)} | ${inline(matched.title)} |`,
      ),
    );

    if (list) {
      lines.push(
        '',
        '### Selected list',
        `**Title:** ${inline(list.title)}`,
        `**Recid:** ${inline(list.recid)} · **Variant:** ${list.variant} · **Run periods:** ${inlineList(list.run_periods)} · **Collision energy:** ${inlineOrNA(list.collision_energy)}`,
        `**File key:** ${inline(list.file_key)}`,
        `**HTTPS:** ${printUrl(list.https_url)}`,
        `**XRootD:** ${list.xrootd_uri ? printUrl(list.xrootd_uri) : NOT_AVAILABLE}`,
        `**Portal:** ${printUrl(list.portal_url)}`,
      );
    }
    if (summary) {
      lines.push(
        '',
        `**Whole list:** ${countOf(summary.run_count, 'run')}, ${countOf(summary.lumi_section_count, 'luminosity section')}, runs ${inlineOrNA(summary.first_run)}–${inlineOrNA(summary.last_run)}`,
      );
    }
    if (result.run_bounds) {
      const { run_min: min, run_max: max, source } = result.run_bounds;
      lines.push(
        `**Run bounds:** run_min ${min ?? 'none'} · run_max ${max ?? 'none'} · source ${source}`,
      );
    }
    if (result.selection) {
      const label = dataset ? 'Selected inside run bounds' : 'Inside run bounds';
      const { first_run: first, last_run: last } = result.selection;
      const span =
        first === undefined && last === undefined
          ? ''
          : `, runs ${inlineOrNA(first)}–${inlineOrNA(last)}`;
      lines.push(
        `**${label}:** ${countOf(result.selection.run_count, 'run')}, ${countOf(result.selection.lumi_section_count, 'luminosity section')}${span}`,
      );
    }

    if (result.luminosity) {
      const { recid, portal_url, tables } = result.luminosity;
      lines.push(
        '',
        '### Integrated luminosity before trigger prescales',
        `**Record:** ${inline(recid)} · ${printUrl(portal_url)}`,
      );
      for (const table of tables) {
        lines.push(
          '',
          `**${table.luminometer}** · ${inline(table.file_key)} · ${printUrl(table.https_url)}`,
          `**Recorded (pb⁻¹):** ${inlineOrNA(table.recorded_pb)} · **Delivered (pb⁻¹):** ${inlineOrNA(table.delivered_pb)}`,
          `**Runs covered:** ${table.runs_covered} · **Lumi sections covered:** ${table.lumi_sections_covered} · **Missing runs:** ${table.runs_missing.join(', ') || 'none'}`,
        );
      }
    }
    lines.push('', `### Runs (${result.runs.length})`);
    if (result.runs.length === 0) {
      if (!list) lines.push('No list read; pick one recid from the matched lists.');
      else lines.push(dataset ? 'No runs matched this selection.' : 'No runs in range.');
    } else {
      lines.push(
        '| Run | Lumi sections | Lumi-section ranges |',
        '|----:|--------------:|:--------------------|',
        ...result.runs.map(
          (run) =>
            `| ${run.run} | ${run.lumi_sections} | ${run.lumi_ranges.map((range) => `${range.first}–${range.last}`).join(', ')} |`,
        ),
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
