/**
 * @fileoverview Tests for the paging arithmetic in the list-tool enrichment
 * helpers: `smallerPage`, the smaller page a too-large search suggests, which
 * must start at the same match and stay within the 10,000-match window.
 * @module tests/tools/enrichment.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { applyLimit, smallerPage } from '@/mcp-server/tools/enrichment.js';

it('reports the count field that was clamped', () => {
  const ctx = createMockContext();
  expect(applyLimit(ctx, 'cern_opendata_get_records', 2001, 2000, false, 'variable_limit')).toEqual(
    {
      limit: 2000,
      fragment: "variable_limit 2001 is above this tool's maximum of 2000, so 2000 was applied.",
    },
  );
  expect(applyLimit(ctx, 'cern_opendata_search_records', 1001, 1000, true).fragment).toMatch(
    /^limit 1001 .*page numbers count pages of 1000\.$/,
  );
});

describe('smallerPage', () => {
  it.each([
    // limit, page, bound → limit, page
    [1000, 3, 250, 250, 9],
    [999, 1, 249.75, 200, 1],
    [997, 2, 249.25, 1, 998],
    [1000, 1, 958.7, 625, 1],
    [1000, 1, 250.9, 250, 1],
    [100, 2, 25, 25, 5],
    [10, 1, 2.5, 2, 1],
    [625, 2, 156, 125, 6],
    [625, 3, 300, 250, 6],
    [1000, 3, 0.4, 1, 2001],
    [1000, 1, 5000, 625, 1],
    [2, 5, 7, 1, 9],
  ])('limit %i, page %i, bound %d → limit %i, page %i', (limit, page, bound, toLimit, toPage) => {
    const smaller = smallerPage(limit, page, bound);
    expect(smaller).toEqual({ limit: toLimit, page: toPage });
    if (!smaller) return;
    expect(smaller.limit).toBeLessThan(limit);
    expect(10_000 % smaller.limit).toBe(0);
    expect((smaller.page - 1) * smaller.limit).toBe((page - 1) * limit);
  });

  it('has no smaller page at limit 1', () => {
    expect(smallerPage(1, 1, 0.25)).toBeUndefined();
    expect(smallerPage(1, 9000, 10)).toBeUndefined();
  });

  it.each([
    [999, 2, 249.75, 111, 10],
    [333, 3, 83.25, 74, 10],
    [999, 10, 249.75, 243, 38],
    [999, 2, 332.99, 111, 10],
    [999, 2, 333, 333, 4],
    [999, 2, 1000, 333, 4],
    [333, 3, 0.1, 1, 667],
  ])('resumes non-tiling limit %i, page %i at bound %d', (limit, page, bound, size, next) => {
    expect(smallerPage(limit, page, bound)).toEqual({ limit: size, page: next });
    expect((next - 1) * size).toBe((page - 1) * limit);
    expect(next * size).toBeLessThanOrEqual(10_000);
  });
});
