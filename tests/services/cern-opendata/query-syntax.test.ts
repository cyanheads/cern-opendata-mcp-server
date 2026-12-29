/**
 * @fileoverview Tests for the search query delimiter scan: what it reports for
 * unbalanced parentheses, range brackets, double quotes and a trailing
 * backslash, what it lets through, and that it reads the query in one pass.
 * @module tests/services/cern-opendata/query-syntax.test
 */

import { describe, expect, it } from 'vitest';
import { scanQuery } from '@/services/cern-opendata/query-syntax.js';
import { normalizeDashes } from '@/services/cern-opendata/typography.js';
import { cpuTimingOptions, expectLinearGrowth, expectLinearTime } from '../../fixtures/cpu-time.js';

const findUnbalancedDelimiter = (query: string) => scanQuery(query).delimiter;

describe('findUnbalancedDelimiter', () => {
  it.each([
    ['(foo', { character: '(', position: 1, problem: 'unclosed' }],
    ['a (b (c) d', { character: '(', position: 3, problem: 'unclosed' }],
    ['(a (b) c', { character: '(', position: 1, problem: 'unclosed' }],
    ['foo)', { character: ')', position: 4, problem: 'unopened' }],
    ['(foo]', { character: ']', position: 5, problem: 'unopened' }],
    ['[2010 TO 2012)', { character: '[', position: 1, problem: 'unclosed' }],
    ['(a [b TO c)]', { character: '(', position: 1, problem: 'unclosed' }],
    ['[a TO b] )', { character: ')', position: 10, problem: 'unopened' }],
    ['title:["a TO b] x"', { character: '[', position: 7, problem: 'unclosed' }],
    ['[a TO "b] c"', { character: '[', position: 1, problem: 'unclosed' }],
    ['{a TO b', { character: '{', position: 1, problem: 'unclosed' }],
    ['"foo', { character: '"', position: 1, problem: 'unclosed' }],
    ['a "b" "c', { character: '"', position: 7, problem: 'unclosed' }],
    ['"foo\\"', { character: '"', position: 1, problem: 'unclosed' }],
    ['foo\\', { character: '\\', position: 4, problem: 'dangling_escape' }],
    ['"foo\\', { character: '\\', position: 5, problem: 'dangling_escape' }],
    ['\\\\\\', { character: '\\', position: 3, problem: 'dangling_escape' }],
  ])('reports %s', (query, expected) => {
    expect(findUnbalancedDelimiter(query)).toEqual(expected);
  });

  it.each([
    '',
    'muon',
    '((a) (b (c)))',
    '[a TO b} {c TO d]',
    '(date_created:[2010 TO 2012] OR title:"x (y")',
    '"a ) ] }"',
    '\\(\\)\\[\\]\\{\\}\\"',
    '"\\\\"',
    "it's",
    'title:[A( TO B]',
    'title:[a TO b)]',
    'title:["a TO b]',
    'title:[a{ TO b]',
    'title:[a[ TO b]',
    'title:["a]" TO "z"]',
    'title:[A" TO B] "muon"',
    'title:[a"b TO c"d] "e"',
  ])('lets %s through', (query) => {
    expect(findUnbalancedDelimiter(query)).toBeUndefined();
  });

  it.each<[string, (length: number) => string]>([
    ['a run of (', (n) => '('.repeat(n)],
    ['a run of " with an odd count', (n) => '"'.repeat(n - 1)],
    ['a run of \\ with an odd count', (n) => '\\'.repeat(n - 1)],
    ['a run of [', (n) => '['.repeat(n)],
    ['quoted bounds inside a range with no closer', (n) => `[${' "x'.repeat(n / 3)}`],
    ['nested openers closed in order', (n) => `${'(['.repeat(n / 4)}${'])'.repeat(n / 4)}`],
  ])('scans %s in time linear in its length', cpuTimingOptions, (_shape, make) => {
    expectLinearTime(make, findUnbalancedDelimiter, { maxMs: 50 });
  });

  it.each<[string, (n: number) => string]>([
    ['unclosed phrase', (n) => `“${'x'.repeat(n)}\ny`],
    ['line breaks', (n) => '  \r\n'.repeat(n / 4)],
    ['nested groups', (n) => '('.repeat(n / 2) + ')'.repeat(n / 2)],
    ['pasted phrases', (n) => '“a–b” '.repeat(n / 6)],
    ['unpaired quotes', (n) => '“'.repeat(n)],
  ])('bounds scans of %s', cpuTimingOptions, (_shape, make) => {
    expectLinearGrowth(make, scanQuery, { maxMs: 250 });
  });

  it('bounds dash normalization on long identifiers', cpuTimingOptions, () => {
    expectLinearGrowth((n) => '−'.repeat(n), normalizeDashes, { maxMs: 150 });
  });
});

describe('findUnbalancedDelimiter on created/updated ranges', () => {
  it.each([
    '_created:[2026-10-01 TO 2026-11-30]',
    '_created:[2026-11-01 TO *]',
    '_created:[* TO 2026-11-01}',
    '_created:{2026-11-01 TO *]',
    '_created:{2024-11-01 TO 2025-01-01}',
    '_updated:[2026-11-04T19:31:39 TO *]',
    '_updated:[2026-11-04T19:31:39 TO 2026-11-04T19:35:34}',
    '_created:[2026-11-01 TO *] AND _updated:[* TO 2026-12-01}',
    '(_created:[2026-11-01 TO *] OR _updated:[2026-11-01 TO *]) muon',
  ])('lets %s through', (query) => {
    expect(findUnbalancedDelimiter(query)).toBeUndefined();
  });

  it.each([
    ['_created:[2026-11-01 TO *', { character: '[', position: 10, problem: 'unclosed' }],
    ['_updated:{* TO 2026-11-01', { character: '{', position: 10, problem: 'unclosed' }],
  ])('still reports the unclosed range %s', (query, expected) => {
    expect(findUnbalancedDelimiter(query)).toEqual(expected);
  });
});
