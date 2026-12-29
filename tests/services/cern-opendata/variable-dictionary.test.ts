/**
 * @fileoverview NanoAOD dictionary file parsing across tree layouts.
 * @module tests/services/cern-opendata/variable-dictionary.test
 */

import { describe, expect, it } from 'vitest';
import { parseVariableDictionary } from '@/services/cern-opendata/variable-dictionary.js';

describe('parseVariableDictionary', () => {
  const events = {
    branches: {
      run: { name: 'run', doc: 'run/i', kind: 'UInt_t', counter: '' },
      Muon_pfRelIso04_all: {
        name: 'Muon_pfRelIso04_all',
        doc: 'PF relative isolation dR=0.4, total (deltaBeta corrections)',
        kind: 'Float_t',
        counter: 'nMuon',
      },
    },
    branchgroups: { run: { kind: 'Variable' }, Muon: { kind: 'Collection' } },
  };

  it('retains scalar groups, sparse rows and duplicate names across trees in file order', () => {
    const trees = {
      Events: events,
      Runs: { branches: { run: { name: 'run' } } },
      LuminosityBlocks: { branches: { run: { name: 'run', counter: ' ' } } },
    };
    expect(parseVariableDictionary({ trees })).toEqual({
      groups: [{ tree: 'Events', names: ['run', 'Muon'] }],
      variables: [
        { tree: 'Events', variable: 'run', description_html: 'run/i', type: 'UInt_t' },
        {
          tree: 'Events',
          variable: 'Muon_pfRelIso04_all',
          type: 'Float_t',
          counter: 'nMuon',
          description_html: 'PF relative isolation dR=0.4, total (deltaBeta corrections)',
        },
        { tree: 'Runs', variable: 'run' },
        { tree: 'LuminosityBlocks', variable: 'run' },
      ],
    });
    expect(parseVariableDictionary({ trees: { Events: events } })?.variables).toHaveLength(2);
  });

  it.each([
    null,
    [],
    {},
    { trees: [] },
    { trees: {} },
    { trees: { Events: { branches: {} } } },
    { trees: { Events: events, Runs: null } },
    { trees: { Events: events, Runs: { branches: [] } } },
    { trees: { Events: events, Runs: { branches: { run: null } } } },
    { trees: { Events: events, Runs: { branches: { run: { name: ' ' } } } } },
  ])('rejects malformed or incomplete dictionaries, case %#', (file) => {
    expect(parseVariableDictionary(file)).toBeUndefined();
  });
});
