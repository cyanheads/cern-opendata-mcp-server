/**
 * @fileoverview The pre-check `cern_opendata_search_records` runs on `query`
 * before sending it: unbalanced parentheses, range brackets and double quotes,
 * and a trailing escape. The portal answers such a query with a 400 or, on
 * some requests, a 500 that no retry clears, so it is refused without one.
 * @module services/cern-opendata/query-syntax
 */

import { normalizeDashes } from './typography.js';

/** The first delimiter problem in a query, `position` counted from 1. */
export interface DelimiterProblem {
  /** The delimiter: `(`, `)`, `[`, `]`, `{`, `}`, `"`, or `\` for a trailing escape. */
  character: string;
  position: number;
  /** `unclosed` opener, `unopened` closer, or a `dangling_escape` that ends the query. */
  problem: 'unclosed' | 'unopened' | 'dangling_escape';
}

const CURLY = '“”„‟';
const WORD = /[\p{L}\p{N}]/u;

/**
 * Prefer a straight pair over any literal punctuation inside it. Only when
 * there is no closing straight quote can a curly one repair the phrase.
 * A lone curly mark remains searchable text. Lookahead ends at the next
 * quote for a curly opener, or the next straight quote for a straight one.
 */
function phraseEnd(query: string, start: number): number {
  const straight = query[start] === '"';
  let fallback = -1;
  for (let i = start + 1; i < query.length; i++) {
    const c = query.charAt(i);
    if (c === '\\') {
      i++;
      continue;
    }
    if (c !== '"' && !CURLY.includes(c)) continue;
    if (straight && c === '"') return i;
    // A quote at the start of the next term opens its own phrase.
    const opensTerm = /\s/.test(query.charAt(i - 1)) && WORD.test(query.charAt(i + 1));
    if (!straight) return opensTerm ? -1 : i;
    if (!opensTerm && fallback < 0) fallback = i;
  }
  return fallback;
}

interface ScannedQuery {
  delimiter?: DelimiterProblem;
  hasTitle: boolean;
  query: string;
}

/**
 * Normalize pasted punctuation and identify title clauses in the same
 * context as delimiter validation. Edits preserve positions. `\` escapes the next
 * character, a `"` phrase is skipped to its closing `"`, and `(` closes with
 * `)`. A range opened by `[` or `{` closes with `]` or `}` (mixed pairs are
 * valid range syntax) and, as in the parser's range state, holds no group or
 * nested range: `(`, `)`, `[` and `{` inside it are bound text. A `"` there
 * opens a quoted bound only where a bound starts, right after the opener or a
 * space, and only when another `"` follows; any other `"` is bound text too
 * (`[A" TO B]` is a range from `A"`). A closer with no matching opener is
 * reported where it stands; otherwise the open range, the innermost open
 * group, or an open phrase.
 */
export function scanQuery(query: string): ScannedQuery {
  const folded = normalizeDashes(query);
  let edited: string[] | undefined;
  let hasTitle = false;
  let boundary = true;
  let field: 'pending' | 'value' | undefined;
  let fieldDepth = 0;
  const groups: number[] = [];
  let phraseAt = 0;
  let pastedEnd = -1;
  let rangeAt = 0;
  const fail = (delimiter: DelimiterProblem) => ({ query, hasTitle, delimiter });
  for (let i = 0; i < query.length; i++) {
    const character = query.charAt(i);
    if (character === '\\') {
      if (i === query.length - 1)
        return fail({ character, position: i + 1, problem: 'dangling_escape' });
      boundary = false;
      if (field) field = 'value';
      i++;
      continue;
    }
    if (phraseAt > 0) {
      if (character === '"') phraseAt = 0;
      continue;
    }
    if (i <= pastedEnd) {
      if (i === pastedEnd) continue;
    } else if (rangeAt > 0) {
      if (character === ']' || character === '}') rangeAt = 0;
      else if (
        character === '"' &&
        (i === rangeAt || query.charAt(i - 1) === ' ') &&
        query.indexOf('"', i + 1) >= 0
      ) {
        phraseAt = i + 1;
      }
      continue;
    } else {
      if (/\s/.test(character)) {
        if (field === 'value') field = undefined;
        boundary = true;
        continue;
      }
      if (boundary && !field && query.startsWith('title:', i)) hasTitle = true;
      if (character === ':') {
        field = 'pending';
        boundary = true;
        continue;
      }
      if (field) field = 'value';
      if (character === '"' || (boundary && CURLY.includes(character))) {
        const end = phraseEnd(query, i);
        if (end >= 0 && (character !== '"' || query[end] !== '"')) {
          edited ??= query.split('');
          edited[i] = '"';
          edited[end] = '"';
          pastedEnd = end;
        } else if (character === '"') {
          phraseAt = i + 1;
        }
      } else if (character === '[' || character === '{') {
        rangeAt = i + 1;
      } else if (character === '(') {
        groups.push(i + 1);
        if (field && !fieldDepth) fieldDepth = groups.length;
        field = undefined;
      } else if (character === ')' || character === ']' || character === '}') {
        if (character !== ')' || groups.pop() === undefined) {
          return fail({ character, position: i + 1, problem: 'unopened' });
        }
        if (groups.length < fieldDepth) fieldDepth = 0;
        field = undefined;
      }
      boundary = character === '(' || (boundary && '+-!'.includes(character));
    }
    if (
      !field &&
      !fieldDepth &&
      character !== folded[i] &&
      WORD.test(query.charAt(i - 1)) &&
      WORD.test(query.charAt(i + 1))
    ) {
      edited ??= query.split('');
      edited[i] = '-';
    }
  }
  if (phraseAt > 0) return fail({ character: '"', position: phraseAt, problem: 'unclosed' });
  if (rangeAt > 0)
    return fail({ character: query.charAt(rangeAt - 1), position: rangeAt, problem: 'unclosed' });
  const innermost = groups.at(-1);
  return innermost === undefined
    ? { query: edited?.join('') ?? query, hasTitle }
    : fail({ character: '(', position: innermost, problem: 'unclosed' });
}
