// SPDX-License-Identifier: Apache-2.0
import { contextGraphSharedMemoryMetaUri } from '@origintrail-official/dkg-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { describedAssetsV1, graphsWithContentV1 } from '../src/internal/listed-copy-expiry.js';
import { openLaneStore } from './_helpers/lane-store.js';

// Runs on Oxigraph, and in the Blazegraph lane once more there: the stores answer some forms of this question differently.
describe('what the store holds of listed copies', () => {
  let lane: Awaited<ReturnType<typeof openLaneStore>>;
  beforeEach(async () => { lane = await openLaneStore(); });
  afterEach(async () => { await lane.close(); });

  const graph = (n: number) => `did:dkg:context-graph:listed/_shared_memory/${n}`;

  // One request names at most 100 graphs, so 300 take three.
  it.each([
    { named: 1, filled: [1] }, { named: 1, filled: [] },
    { named: 2, filled: [1, 2] }, { named: 2, filled: [2] }, { named: 2, filled: [] },
    { named: 300, filled: [1, 2, 100, 101, 299] },
  ])('finds $filled among $named', async ({ named, filled }) => {
    // Another graph has content as well, and several rows of a graph count once.
    await lane.store.insert([...filled, 999].flatMap(n => ['a', 'b'].map(name => (
      { subject: `urn:${name}:${n}`, predicate: 'urn:p', object: '"x"', graph: graph(n) }))));
    const found = await graphsWithContentV1(lane.store, Array.from({ length: named }, (_, at) => graph(at + 1)));
    expect([...found].sort()).toEqual(filled.map(graph).sort());
  });

  // An operation names its asset as an IRI or, from earlier versions, as a text; a head has the asset's name in its own.
  it.each([{ named: 1, described: [1] }, { named: 2, described: [2] }, { named: 3, described: [1, 2, 3] }, { named: 3, described: [] }, { named: 250, described: [1, 2, 3, 100, 101, 250] }])(
    'tells that $described of $named assets have an operation or a head', async ({ named, described }) => {
      const DKG = 'http://dkg.io/ontology/';
      const asset = (n: number) => `did:dkg:otp:20430/0x1111111111111111111111111111111111111111/${n}`;
      const meta = contextGraphSharedMemoryMetaUri('listed');
      await lane.store.insert([...described, 999].flatMap(n => n % 3 === 0
        ? [{ subject: `${asset(n)}#dkg-swm-head`, predicate: `${DKG}shareOperationId`, object: `"${n}"`, graph: meta }]
        : ['a', 'b'].map(name => ({ subject: `urn:${name}:${n}`, predicate: `${DKG}kaUal`, object: n % 3 === 1 ? asset(n) : `"${asset(n)}"`, graph: meta }))));
      const found = await describedAssetsV1(lane.store, 'listed', Array.from({ length: named }, (_, at) => asset(at + 1)));
      expect([...found].sort()).toEqual(described.map(asset).sort());
    });
});
