/**
 * @fileoverview Project NanoAOD dictionary files in tree and branch order.
 * @module services/cern-opendata/variable-dictionary
 */

import { definedOnly, str, strList } from './normalize.js';
import type { RecordVariable } from './types.js';

/** Cached dictionary before matching. A branch name can occur in several trees. */
export interface VariableDictionary {
  readonly groups: readonly { readonly tree: string; readonly names: readonly string[] }[];
  readonly variables: readonly Readonly<RecordVariable>[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reject incomplete tree or branch structures rather than reporting partial counts. */
export function parseVariableDictionary(json: unknown): VariableDictionary | undefined {
  if (!isObject(json) || !isObject(json.trees)) return;
  const variables: RecordVariable[] = [];
  const groups: { tree: string; names: string[] }[] = [];
  for (const [tree, data] of Object.entries(json.trees)) {
    if (!str(tree) || !isObject(data) || !isObject(data.branches)) return;
    if (isObject(data.branchgroups)) {
      const names = strList(Object.keys(data.branchgroups));
      if (names) groups.push({ tree, names });
    }
    for (const branch of Object.values(data.branches)) {
      if (!isObject(branch)) return;
      const variable = str(branch.name);
      if (!variable) return;
      variables.push(
        definedOnly<RecordVariable>({
          variable,
          tree,
          counter: str(branch.counter),
          type: str(branch.kind),
          description_html: str(branch.doc),
          unit: undefined,
        }),
      );
    }
  }
  return variables.length ? { variables, groups } : undefined;
}
