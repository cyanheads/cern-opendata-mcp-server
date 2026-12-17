/**
 * @fileoverview Tests for the paging arithmetic in the list-tool enrichment
 * helpers: `smallerPage`, the smaller page a too-large search suggests, which
 * must start at the same match and keep its limit a divisor of the
 * 10,000-match window.
 * @module tests/tools/enrichment.test
 */

import { describe, expect, it } from 'vitest';
import { smallerPage } from '@/mcp-server/tools/enrichment.js';

describe('smallerPage', () => {
  it.each([
    // limit, page, bound → limit, page
    [1000, 3, 250, 250, 9],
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
});
