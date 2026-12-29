/**
 * @fileoverview Read the per-run brilcalc tables published by CMS.
 * @module services/cern-opendata/luminosity-table
 */

/** Keep the published digits as integers until a selection has been summed. */
interface RunRow {
  delivered: number;
  nls: number;
  recorded: number;
}

/** Scale for converting a sum of published integer units into pb⁻¹. */
export interface LuminosityTable {
  readonly rows: ReadonlyMap<number, RunRow>;
  readonly unitsPerPb: number;
}

function count(cell: string): number {
  return /^\d+$/.test(cell) && Number.isSafeInteger(Number(cell)) ? Number(cell) : Number.NaN;
}

/** CMS prints three fractional digits in /ub and nine in /fb. */
function amount(cell: string, digits: number): number {
  const [whole, fraction = '', extra] = cell.split('.');
  if (!whole || extra !== undefined || fraction.length > digits || cell.endsWith('.'))
    return Number.NaN;
  return count(whole + fraction.padEnd(digits, '0'));
}

/**
 * Reject incomplete files and ambiguous units. The summary's run and section
 * counts detect truncation, but its luminosity is rounded independently.
 */
export function parseLuminosityTable(text: string): LuminosityTable | undefined {
  const rows = new Map<number, RunRow>();
  let digits: number | undefined;
  let sections = 0;
  let summary = false;
  for (const line of text.split('\n')) {
    const body = line.trim();
    if (!body || body.startsWith('#') || body.startsWith('+')) continue;
    if (!body.startsWith('|') || !body.endsWith('|')) return;
    const cells = body
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    if (cells.length !== 6) return;
    const [id = '', time, nls = '', ncms = '', delivered = '', recorded = ''] = cells;
    if (digits === undefined) {
      if (id !== 'run:fill' || time !== 'time' || nls !== 'nls' || ncms !== 'ncms') return;
      if (delivered === 'delivered(/ub)' && recorded === 'recorded(/ub)') digits = 3;
      else if (delivered === 'delivered(/fb)' && recorded === 'recorded(/fb)') digits = 9;
      else return;
      continue;
    }
    if (id === 'nfill' && time === 'nrun' && nls === 'nls' && ncms === 'ncms' && !summary) {
      summary = true;
      continue;
    }
    if (summary) {
      if (!rows.size || count(time ?? '') !== rows.size || count(nls) !== sections) return;
      // Run2015E has free-form normtag diagnostics after the summary.
      return { rows, unitsPerPb: digits === 3 ? 1e9 : 1e6 };
    }
    const run = count(id.split(':')[0] ?? '');
    const ls = count(nls);
    const cms = count(ncms);
    const d = amount(delivered, digits);
    const r = amount(recorded, digits);
    if (
      !/^\d+:\d+$/.test(id) ||
      !run ||
      rows.has(run) ||
      !ls ||
      !(cms <= ls) ||
      !Number.isFinite(d) ||
      !Number.isFinite(r)
    )
      return;
    rows.set(run, { nls: ls, delivered: d, recorded: r });
    sections += ls;
  }
  return undefined;
}
