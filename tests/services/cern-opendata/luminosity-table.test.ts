/**
 * @fileoverview Published brilcalc formats and unreadable file cases.
 * @module tests/services/cern-opendata/luminosity-table.test
 */
import { describe, expect, it } from 'vitest';
import { parseLuminosityTable } from '@/services/cern-opendata/luminosity-table.js';

const first = '| 273158:4915 | 05/11/16 20:42:35 | 1283 | 1279 | 0.054088333 | 0.050641511 |';
const table = `#Data tag : 23v1 , Norm tag: composite
+------------+
| run:fill | time | nls | ncms | delivered(/fb) | recorded(/fb) |
${first}
| 273302:4919 | 05/13/16 02:13:38 | 459 | 459 | 0.017147626 | 0.016450122 |
#Summary:
| nfill | nrun | nls | ncms | totdelivered(/fb) | totrecorded(/fb) |
| 2 | 2 | 1742 | 1738 | 0.071235959 | 0.067091633 |
`;

describe('CMS per-run luminosity tables', () => {
  it('counts nls independently of ncms, ignoring post-summary normtag warnings from Run2015E', () => {
    const parsed = parseLuminosityTable(
      `${table}Warning: problems found in merging -i and --normtag selections:
  in run 262163 [[1, 235]] is not a superset of [[1, 117], [119, 242]]
#Check JSON:`.replaceAll('\n', '\r\n'),
    );
    expect(parsed?.rows.size).toBe(2);
    expect(parsed?.unitsPerPb).toBe(1e6);
    expect(parsed?.rows.get(273158)).toEqual({
      nls: 1283,
      delivered: 54088333,
      recorded: 50641511,
    });
  });
  it('reads /ub with real zeroes and rounded summary values', () => {
    const parsed =
      parseLuminosityTable(`| run:fill | time | nls | ncms | delivered(/ub) | recorded(/ub) |
| 136035:1117 | 05/22/10 06:06:05 | 244 | 244 | 165.605 | 0.000 |
| nfill | nrun | nls | ncms | totdelivered(/ub) | totrecorded(/ub) |
| 1 | 1 | 244 | 244 | 165.605 | 0.000 |`);
    expect(parsed?.unitsPerPb).toBe(1e9);
    expect(parsed?.rows.get(136035)).toEqual({ nls: 244, delivered: 165605, recorded: 0 });
  });
  it.each([
    ['no rows', ''],
    ['unknown units', table.replaceAll('/fb', '/nb')],
    ['mixed units', table.replace('/fb', '/ub')],
    ['truncated', table.split('#Summary')[0] ?? ''],
    ['dropped row', table.replace(first, '')],
    ['duplicate run', table.replace('273302', '273158')],
    ['broken identifier', table.replace('273302:4919', '273302')],
    ['fractional sections', table.replace('1283', '1283.5')],
    ['invalid amount', table.replace('0.054088333', 'NaN')],
    ['invalid recorded', table.replace('0.050641511', '-4')],
    ['inconsistent total', table.replace('1742', '1743')],
    ['extra cells', table.replace('1283', '1283|0')],
    ['empty amount', table.replace('0.054088333', '')],
  ])('rejects %s', (_, text) => expect(parseLuminosityTable(text)).toBeUndefined());
});
