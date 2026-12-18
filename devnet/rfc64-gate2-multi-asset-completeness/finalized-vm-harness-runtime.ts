import type { DKGAgent, ContextGraphSubscriptionRecord, ContextGraphSubscriptionStore } from '@origintrail-official/dkg-agent';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGEvent } from '@origintrail-official/dkg-core';
import { finalizedReady, type CheckedFinalizedMode } from './finalized-mode.ts';
import { RFC64_GATE2_DEPLOYMENT } from './finalized-mode.ts';
export { RFC64_GATE2_DEPLOYMENT };
import type { CheckedVmMode } from './finalized-mode.ts';
import { plainRecord, plainArray, requiredString } from './wire-values.ts';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  type Digest32V1,
  type EvmAddressV1,
  type NetworkIdV1,
} from '@origintrail-official/dkg-core';

import {
  FinalizedVmLoopbackMockChainAdapterV1,
  createFinalizedVmLoopbackRpcV1,
  type FinalizedVmLoopbackFixtureConfigV1,
} from '../../packages/agent/test-support/rfc64-finalized-vm-loopback-fixture.js';

const RFC64_GATE2_CONTEXT_GRAPH_STORAGE_ADDRESS =
  '0x3333333333333333333333333333333333333333' as EvmAddressV1;
const RFC64_GATE2_KNOWLEDGE_ASSET_STORAGE_ADDRESS =
  '0x5555555555555555555555555555555555555555' as EvmAddressV1;

export interface FinalizedVmHarnessRuntimeV1 {
  readonly contextGraphId: string;
  readonly chainAdapter: FinalizedVmLoopbackMockChainAdapterV1;
  readonly rpcUrl: string;
  close(): Promise<void>;
}

const FINALIZED_BLOCK_HASH = `0x${'77'.repeat(32)}`;

export async function startFinalizedVmHarnessRuntimeV1(
  config: Readonly<CheckedVmMode>,
): Promise<Readonly<FinalizedVmHarnessRuntimeV1>> {
  const fixture = Object.freeze({
    accessPolicy: config.accessPolicy,
    active: true,
    assertedAtChainId: RFC64_GATE2_DEPLOYMENT.assertedAtChainId,
    assertedAtKav10Address:
      RFC64_GATE2_DEPLOYMENT.assertedAtKav10Address as EvmAddressV1,
    knowledgeAssetStorageAddress: RFC64_GATE2_KNOWLEDGE_ASSET_STORAGE_ADDRESS,
    assets: Object.freeze(config.assets.map((asset) => Object.freeze({
      assertionRoot: asset.assertionRoot,
      assertionVersion: asset.assertionVersion,
      authorAddress: asset.authorAddress,
      kaId: asset.kaId,
      publisherAddress: '0x6666666666666666666666666666666666666666' as EvmAddressV1,
    }))),
    blockHash: FINALIZED_BLOCK_HASH as Digest32V1,
    blockNumberQuantity: '0x7b',
    contextGraphStorageAddress: RFC64_GATE2_CONTEXT_GRAPH_STORAGE_ADDRESS,
    nameHash: config.nameHash,
    networkId: RFC64_GATE2_DEPLOYMENT.networkId as NetworkIdV1,
    onChainContextGraphId: config.onChainContextGraphId,
    ownerAddress: config.assets[0]!.authorAddress,
    publishPolicy: 1,
  } satisfies FinalizedVmLoopbackFixtureConfigV1);
  const rpcFixture = createFinalizedVmLoopbackRpcV1(fixture);
  const chainAdapter = new FinalizedVmLoopbackMockChainAdapterV1(fixture);
  const created = await chainAdapter.createOnChainContextGraph({
    accessPolicy: config.accessPolicy,
    publishPolicy: 1,
    nameHash: config.nameHash,
  });
  if (created.contextGraphId.toString() !== config.onChainContextGraphId) {
    throw new Error('mock chain created a different numeric context graph id');
  }

  let activeServer: Server | undefined;
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST') {
        response.writeHead(405, { 'content-type': 'text/plain' });
        response.end('method not allowed');
        return;
      }
      const chunks: Buffer[] = [];
      let byteLength = 0;
      for await (const chunk of request) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        byteLength += bytes.byteLength;
        if (byteLength > 1_000_000) throw new Error('JSON-RPC request exceeds 1 MiB');
        chunks.push(bytes);
      }
      const call = plainRecord(
        JSON.parse(Buffer.concat(chunks).toString('utf8')),
        'finalized VM JSON-RPC call',
      );
      const method = requiredString(call.method, 'finalized VM JSON-RPC method');
      const params = plainArray(call.params, 'finalized VM JSON-RPC params');
      const result = rpcFixture.respond(method, params);
      sendRpcResponse(response, call.id, { result });
    } catch (error) {
      sendRpcResponse(response, null, {
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      });
    }
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  activeServer = server;
  const address = server.address() as AddressInfo | null;
  if (address === null) {
    await closeServer(server);
    throw new Error('finalized VM JSON-RPC server has no address');
  }
  return Object.freeze({
    contextGraphId: config.contextGraphId,
    chainAdapter,
    rpcUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      const current = activeServer;
      activeServer = undefined;
      if (current !== undefined) await closeServer(current);
    },
  });
}

function sendRpcResponse(
  response: ServerResponse,
  id: unknown,
  payload: Readonly<{ readonly result: unknown } | { readonly error: unknown }>,
): void {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
    server.closeIdleConnections();
  });
}

/** Keep the selected adapter, its startup barrier and cleanup together. */
export async function selectGate2Runtime(mode: CheckedFinalizedMode) {
  if (mode.kind === 'off') {
    const network = mode.networkChainId ?? null;
    return {
      agentOptions: network === null ? {} : { chainAdapter: new MockChainAdapter(network) },
      async start(agent: DKGAgent) {
        await agent.start();
        if (agent.activeChainId !== network) throw new Error('Agent started on the wrong network');
        return { ...finalizedReady('off'), activeChainId: agent.activeChainId };
      },
      async close() {},
    };
  }
  const vm = await startFinalizedVmHarnessRuntimeV1(mode);
  return {
    agentOptions: {
      chainAdapter: vm.chainAdapter,
      chainConfig: {
        rpcUrl: vm.rpcUrl,
        hubAddress: '0x3333333333333333333333333333333333333333',
        operationalKeys: [`0x${'12'.repeat(32)}`],
      },
      contextGraphSubscriptionStore: createHarnessSubscriptionStore(vm.contextGraphId),
    },
    async start(agent: DKGAgent) {
      let discovered = false;
      const observe = (value: unknown) => {
        const event = plainRecord(value, 'Context Graph chain event');
        if (event.onChainId === mode.onChainContextGraphId) {
          discovered = event.nameHash === mode.nameHash && event.accessPolicy === mode.accessPolicy;
        }
      };
      agent.eventBus.on(DKGEvent.CONTEXT_GRAPH_CHAIN_EVENT, observe);
      try {
        await agent.start();
        await agent.awaitInitialChainPoll();
        if (!discovered) throw new Error('Initial chain poll did not discover the expected Context Graph');
        if (agent.activeChainId !== RFC64_GATE2_DEPLOYMENT.networkId) throw new Error('VM network mismatch');
        return { ...finalizedReady('vm'), activeChainId: agent.activeChainId };
      } finally {
        agent.eventBus.off(DKGEvent.CONTEXT_GRAPH_CHAIN_EVENT, observe);
      }
    },
    close: () => vm.close(),
  };
}

/** Model an already-durable subscription through the production restore boundary. */
function createHarnessSubscriptionStore(
  contextGraphId: string,
): ContextGraphSubscriptionStore {
  const records = new Map<string, ContextGraphSubscriptionRecord>([[contextGraphId, {
    id: contextGraphId,
    subscribed: true,
    synced: false,
    syncScoped: true,
  }]]);
  return {
    loadAll: async () => [...records.values()].map((record) => ({ ...record })),
    load: async (id) => {
      const record = records.get(id);
      return record === undefined ? null : { ...record };
    },
    save: async (record) => { records.set(record.id, { ...record }); },
    delete: async (id) => { records.delete(id); },
  };
}
