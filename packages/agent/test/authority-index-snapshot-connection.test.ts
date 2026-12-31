/// <reference lib="es2024.promise" />
// SPDX-License-Identifier: Apache-2.0
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DKGNode, ProtocolRouter } from '@origintrail-official/dkg-core';
import {
  activeRpcRequestContext, createRpcRequestProvider, withRpcRequestContext, withRpcRequestTimeout,
} from '@origintrail-official/dkg-chain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextGraphAuthorityIndex } from '../../chain/src/context-graph-authority-index.js';
import {
  AUTHORITY_INDEX_SNAPSHOT_MAX_REQUEST_BYTES,
  PROTOCOL_CONTEXT_GRAPH_AUTHORITY_INDEX_SNAPSHOT,
  createAuthorityIndexSnapshotClient,
} from '../src/authority-index-snapshot-service.js';
import { createAuthorityIndexSnapshotTransport } from '../src/authority-index-snapshot-transport.js';

const ASK = '/test/needs-a-chain-read/1.0.0';
const HEAD = 100_000;
const hash = (block: number) => `0x${block.toString(16).padStart(64, '0')}`;

/**
 * A read that needs the index snapshot dials a core for it. The read may wait
 * a few seconds only; the connection stays, and the core uses it as well.
 */
describe('the connection an index snapshot was fetched over', () => {
  const nodes: DKGNode[] = [];
  let endpoint: Server;
  /** Answers one chain request. */
  let answer: (response: ServerResponse) => void;
  let chainRequests: number;

  beforeEach(async () => {
    chainRequests = 0;
    answer = response => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify([{ jsonrpc: '2.0', id: 1, result: '0x2a' }]));
    };
    endpoint = createServer((request, response) => {
      request.resume();
      chainRequests += 1;
      answer(response);
    });
    await new Promise<void>(resolve => { endpoint.listen(0, '127.0.0.1', resolve); });
  });

  afterEach(async () => {
    for (const node of nodes.splice(0)) await node.stop();
    endpoint.closeAllConnections();
    await new Promise(resolve => { endpoint.close(resolve); });
  });

  async function start(): Promise<{ node: DKGNode; router: ProtocolRouter }> {
    const node = new DKGNode({ listenAddresses: ['/ip4/127.0.0.1/tcp/0'], enableMdns: false });
    nodes.push(node);
    await node.start();
    return { node, router: new ProtocolRouter(node) };
  }

  /** `here` asked `core` for a snapshot, got none in time, and stays connected to it. */
  async function afterSnapshotTimeLimit() {
    const [here, core] = [await start(), await start()];
    const release = Promise.withResolvers<void>();
    const snapshotAsked = vi.fn();
    core.router.register(PROTOCOL_CONTEXT_GRAPH_AUTHORITY_INDEX_SNAPSHOT, async () => {
      snapshotAsked();
      await release.promise;
      return new TextEncoder().encode(JSON.stringify({ version: 1, status: 'unavailable' }));
    }, { maxReadBytes: AUTHORITY_INDEX_SNAPSHOT_MAX_REQUEST_BYTES });

    const provider = createRpcRequestProvider(`http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`, {
      maxRetries: 0, providerOptions: { cacheTimeout: -1, batchMaxCount: 1 },
    });
    const served: Array<{ requestClass: string; signal: AbortSignal | undefined }> = [];
    here.router.register(ASK, async (_data, _peer, options) => {
      served.push({ requestClass: activeRpcRequestContext().requestClass, signal: options?.signal });
      const [block] = await provider._send({ id: 1, jsonrpc: '2.0', method: 'eth_blockNumber', params: [] });
      return new TextEncoder().encode(String((block as { result: string }).result));
    });

    const client = createAuthorityIndexSnapshotClient({
      config: { trustedCorePeers: [core.node.multiaddrs[0]!] },
      request: createAuthorityIndexSnapshotTransport(() => ({ started: true, ...here })),
    });
    const index = new ContextGraphAuthorityIndex({
      load: async () => undefined, compareAndSwap: async () => 1, invalidate: async () => 1,
    }, { trustDomain: 'core', maxTailBlocks: 200, fetchSnapshot: client.fetchSnapshot });
    // The same two boundaries as the repair of a committed share, with a shorter limit.
    await expect(withRpcRequestContext({ requestClass: 'background' }, () => withRpcRequestTimeout(1_000, 'the read', () => (
      index.view({
        scope: 'evm:1:hub', readScope: {}, deploymentBlockNumber: 10, pageSize: 2_000, durableReorgHoldbackBlocks: 50,
        finalized: { number: HEAD, hash: hash(HEAD) }, readBlockHash: async block => hash(block), readPage: async () => [],
      })
    )))).rejects.toThrow('the read timed out after 1000ms');
    release.resolve();
    expect(snapshotAsked).toHaveBeenCalledOnce();
    expect(core.node.libp2p.getConnections()).toHaveLength(1);
    const ask = async () => new TextDecoder().decode(await core.router.send(here.node.peerId, ASK, new Uint8Array([1])));
    return { here, ask, served };
  }

  it('serves later requests of that core which need a chain read', async () => {
    const { ask, served } = await afterSnapshotTimeLimit();
    await expect(ask()).resolves.toBe('0x2a');
    await expect(ask()).resolves.toBe('0x2a');
    expect(chainRequests).toBe(2);
    // They are requests of the core now, not background work of this node.
    expect(served.map(({ requestClass }) => requestClass)).toEqual(['foreground', 'foreground']);
  }, 30_000);

  it('does not hold up a stop, which ends such a request through its own signal', async () => {
    const { here, ask, served } = await afterSnapshotTimeLimit();
    answer = () => {}; // The endpoint never answers.
    const asked = ask().catch((error: unknown) => error);
    await vi.waitFor(() => expect(chainRequests).toBe(1), { timeout: 5_000 });
    expect(served[0]!.signal?.aborted).toBe(false);
    const began = performance.now();
    await here.node.stop();
    expect(performance.now() - began).toBeLessThan(5_000);
    expect(served[0]!.signal?.aborted).toBe(true);
    await asked;
  }, 30_000);
});
