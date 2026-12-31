import { describe, expect, it } from 'vitest';
import { contextGraphVerifiableMemoryUri } from '../src/constants.js';
import {
  graphBelongsToContextGraphRoots,
  memoryViewDiscoveredGraph,
  memoryViewPartitions,
  sharedViewGraphSelection,
} from '../src/memory-view-selection.js';

const root = 'did:dkg:context-graph:research';

describe('shared memory-view graph selection', () => {
  it.each([undefined, '', 'equipment'])('matches exact VM reads to the selected family for %j', partition => {
    const selection = sharedViewGraphSelection('verifiable-memory', 'research', [partition]);
    expect(contextGraphVerifiableMemoryUri('research', 'v1', partition)).toBe(selection.graphPrefixes[0] + 'v1');
  });

  it('fans out only whole-graph requests and preserves registry order', () => {
    const registry = new Set(['equipment', 'people']);
    expect(memoryViewPartitions(undefined, registry)).toEqual([undefined, 'equipment', 'people']);
    expect(memoryViewPartitions('equipment', registry)).toEqual(['equipment']);
    expect(memoryViewPartitions(undefined, registry, false)).toEqual([undefined]);
    expect(memoryViewPartitions('', registry, false)).toEqual([undefined]);
  });

  it('keeps VM root, registered partitions and one-segment chain data in the same selection', () => {
    expect(sharedViewGraphSelection('verifiable-memory', 'research', [undefined, 'equipment'])).toEqual({
      graphs: [root, `${root}/equipment`],
      graphPrefixes: [`${root}/_verifiable_memory/`, `${root}/equipment/_verifiable_memory/`],
      oneSegmentPrefixes: [`${root}/context/`],
    });
    expect(sharedViewGraphSelection('verifiable-memory', 'research', ['equipment'])).toEqual({
      graphs: [`${root}/equipment`], graphPrefixes: [`${root}/equipment/_verifiable_memory/`], oneSegmentPrefixes: [],
    });
    expect(sharedViewGraphSelection('verifiable-memory', 'research', ['']).oneSegmentPrefixes)
      .toEqual([`${root}/context/`]);
  });

  it('keeps SWM disjoint from VM and per-chain data', () => {
    expect(sharedViewGraphSelection('shared-working-memory', 'research', [undefined, 'equipment'])).toEqual({
      graphs: [`${root}/_shared_memory`, `${root}/equipment/_shared_memory`],
      graphPrefixes: [`${root}/_shared_memory/`, `${root}/equipment/_shared_memory/`], oneSegmentPrefixes: [],
    });
  });

  it.each([
    ['123', true], ['', false], ['123/asset', false], ['123/_meta', false],
    ['123/staging/item', false], ['_meta', false],
  ])('bounds per-chain discovery to one eligible segment: %s', (suffix, accepted) => {
    expect(memoryViewDiscoveredGraph(`${root}/context/${suffix}`, `${root}/context/`, true)).toBe(accepted);
  });

  it('allows nested view partitions while excluding metadata, staging and unrelated prefixes', () => {
    const prefix = `${root}/_verifiable_memory/`;
    expect(memoryViewDiscoveredGraph(`${prefix}asset/version`, prefix)).toBe(true);
    for (const graph of [`${root}/_shared_memory/asset`, `${prefix}asset/_meta`, `${prefix}staging/asset`]) {
      expect(memoryViewDiscoveredGraph(graph, prefix)).toBe(false);
    }
  });

  it('fences entire child roots without accidentally fencing similarly named siblings', () => {
    const children = new Set([`${root}/child`, 'did:dkg:context-graph:other']);
    for (const graph of [`${root}/child`, `${root}/child/_verifiable_memory/asset`, 'did:dkg:context-graph:other/_meta']) {
      expect(graphBelongsToContextGraphRoots(graph, children)).toBe(true);
    }
    for (const graph of [root, `${root}/childhood`, `${root}/childhood/asset`, `${root}/_shared_memory/asset`]) {
      expect(graphBelongsToContextGraphRoots(graph, children)).toBe(false);
    }
    expect(graphBelongsToContextGraphRoots(`${root}/child`, [])).toBe(false);
  });
});
