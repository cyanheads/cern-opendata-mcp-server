/**
 * @fileoverview Pasted punctuation in portal identifiers and search inputs.
 * @module services/cern-opendata/typography
 */

/** Fold typographic hyphens, dashes and the mathematical minus sign. */
export function normalizeDashes(value: string): string {
  return value.replace(/[\u2010-\u2015\u2212]/g, '-');
}
