// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import { ethers } from 'ethers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contextGraphDataGraphUri, contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import { BlazegraphStore, BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromSparqlEndpoint } from '@origintrail-official/dkg-storage';
import { applyReadmissions, readmissionTime, removalRows } from '../src/member-readmission.js';

const contextGraphId = `member-readmission-${randomUUID()}`;

describe('taking a removed member back (live Blazegraph)', () => {
  let store: BlazegraphStore;
  let manager: BlazegraphNamespaceManager;
  let handles: Awaited<ReturnType<BlazegraphNamespaceManager['acquireMany']>>;

  beforeAll(async () => {
    const endpoint = process.env.BLAZEGRAPH_TEST_URL;
    if (!endpoint) throw new Error('BLAZEGRAPH_TEST_URL is required for the live Blazegraph suite');
    manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(endpoint) });
    handles = await manager.acquireMany([contextGraphId]);
    store = new BlazegraphStore(handles[0]!.sparqlUrl, { timeout: 15_000 });
  });
  afterAll(async () => {
    if (store) await store.close();
    if (handles) await manager.disposeAll(handles);
  });

  const stored = async (): Promise<string[]> => {
    const rows = await store.query(`SELECT ?o WHERE { GRAPH <${contextGraphMetaGraphUri(contextGraphId)}> {
      <${contextGraphDataGraphUri(contextGraphId)}> ?p ?o } }`);
    return (rows.type === 'bindings' ? rows.bindings : []).map((row) => row['o']!).sort();
  };

  it('takes out the older removal of that member and nothing else', async () => {
    const [member, other] = [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address];
    const othersRemoval = await removalRows(store, contextGraphId, other);
    await store.insert([...await removalRows(store, contextGraphId, member), ...othersRemoval]);
    // A time far ahead of the clock does not count.
    const [, time] = await removalRows(store, contextGraphId, member);
    await store.insert([{ ...time!, object: `"${member.toLowerCase()} ${Date.now() + 86_400_000}"` }]);

    const atMs = await readmissionTime(store, contextGraphId, member);
    const readmitted = new Map([[member.toLowerCase(), atMs!]]);
    await applyReadmissions(store, contextGraphId, readmitted);
    expect(await stored()).toEqual(othersRemoval.map(({ object }) => object).sort());
    expect(await readmissionTime(store, contextGraphId, member)).toBeUndefined();

    const laterRemoval = await removalRows(store, contextGraphId, member);
    await store.insert(laterRemoval);
    await applyReadmissions(store, contextGraphId, readmitted);
    expect(await stored()).toEqual([...othersRemoval, ...laterRemoval].map(({ object }) => object).sort());
  });
});
