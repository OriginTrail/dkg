import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { ethers } from 'ethers';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { DKGAgent, KaNumberAllocator } from '@origintrail-official/dkg-agent';
import { DashboardDB, SqliteKaNumberStore } from '@origintrail-official/dkg-node-ui';
import { TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { installHardhatACKProvider } from '../../agent/test/_helpers/v10-acks.js';
import { createEVMAdapter, createProvider, getSharedContext, HARDHAT_KEYS, revertSnapshot, takeSnapshot } from '../../chain/test/evm-test-context.js';
import { mintTokens } from '../../chain/test/hardhat-harness.js';
import { TEST_SNAPSHOT_STORAGE } from '../../../scripts/testing/snapshot-storage.js';
import { createKnowledgeAssetVmPublishHandler } from '../src/daemon/lifecycle.js';
import { createRequestActor, type RequestContext } from '../src/daemon/routes/context.js';
import { handleEpcisRoutes } from '../src/daemon/routes/epcis.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CG = 'epcis-events-publication';
const EPC = 'urn:epc:id:sgtin:4012345.011111.1001';
const EVENT_ID = 'urn:uuid:captured-event';

let agent: DKGAgent | undefined;
let store: OxigraphStore;
let dashboard: DashboardDB | undefined;
let dataDir: string | undefined;
let snapshot: string | undefined;

beforeAll(async () => {
  snapshot = await takeSnapshot();
  await mintTokens(createProvider(), getSharedContext().hubAddress, HARDHAT_KEYS.DEPLOYER,
    new ethers.Wallet(HARDHAT_KEYS.CORE_OP).address, ethers.parseEther('50000000'));
  dataDir = await mkdtemp(join(tmpdir(), 'dkg-epcis-events-'));
  dashboard = new DashboardDB({ dataDir });
  store = new OxigraphStore();
  const chainAdapter = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
  agent = await DKGAgent.create({
    name: 'EPCIS Events Fixture', dataDir, listenPort: 0, listenHost: '127.0.0.1', skills: [],
    store, chainAdapter, nodeRole: 'core',
    kaNumberAllocator: new KaNumberAllocator(new SqliteKaNumberStore(dashboard)),
    rfc64CatalogActivation: { enabled: false },
    sharedMemoryPublicSnapshotStorage: TEST_SNAPSHOT_STORAGE,
  });
  await agent.start();
  await installHardhatACKProvider(agent, chainAdapter);
  await agent.createContextGraph({ id: CG, name: CG, description: '' });
  await agent.registerContextGraph(CG);
}, 120_000);

afterAll(async () => {
  try {
    await agent?.stop();
  } finally {
    await store?.close();
    dashboard?.close();
    if (snapshot) await revertSnapshot(snapshot);
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  }
}, 120_000);

async function request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Record<string, any>> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, url: path, headers: { host: '127.0.0.1' },
  });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0, body: '', writableEnded: false, setHeader() {},
    writeHead(status: number) { this.statusCode = status; return this; },
    end(text?: string) { this.body = text ?? ''; this.writableEnded = true; return this; },
  });
  const url = new URL(path, 'http://127.0.0.1');
  const authentication = requestAuthentication({ kind: 'nodeOperator' });
  const requestAgentAddress = agent!.getDefaultAgentAddress()!;
  await handleEpcisRoutes({
    req, res, url, path: url.pathname, agent, authentication, requestAgentAddress,
    actor: createRequestActor(authentication, () => requestAgentAddress),
    config: { epcis: { contextGraphId: CG }, publisher: { enabled: true } }, publisherState: { availability: { available: true } },
  } as unknown as RequestContext);
  expect([200, 202], res.body).toContain(res.statusCode);
  return JSON.parse(res.body);
}
const events = async (filter: Record<string, string>) =>
  (await request('GET', `/api/epcis/events?${new URLSearchParams(filter)}`)).epcisBody.queryResults.resultsBody.eventList;

it('finds a captured event in shared memory, and after its publication in the finalized data', async () => {
  const filters: Record<string, string>[] = [{}, { epc: EPC }, { eventID: EVENT_ID }, { eventType: 'ObjectEvent' }];
  const { captureID } = await request('POST', '/api/epcis/capture', { epcisDocument: { public: {
    '@context': { '@vocab': 'https://gs1.github.io/EPCIS/', type: '@type', eventID: '@id' },
    type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2024-03-01T08:00:00Z',
    epcisBody: { eventList: [{
      type: 'ObjectEvent', eventID: EVENT_ID, eventTime: '2024-03-01T08:00:00Z', eventTimeZoneOffset: '+00:00',
      action: 'OBSERVE', epcList: [EPC], bizStep: 'https://ref.gs1.org/cbv/BizStep-shipping',
    }] },
  } } });
  const publisher = new TripleStoreAsyncLiftPublisher(store, {
    knowledgeAssetVmPublishHandler: createKnowledgeAssetVmPublishHandler(agent!),
    publicSnapshotStore: agent!.publicSnapshotStore,
  });
  const captured = await publisher.getStatus(captureID);
  if (captured?.request.jobType !== 'knowledge-asset-vm-publish') throw new Error('Expected a queued KA publication');
  const row = {
    eventID: EVENT_ID, type: 'ObjectEvent', eventTime: '2024-03-01T08:00:00Z', eventTimeZoneOffset: '+00:00', action: 'OBSERVE',
    epcList: [EPC], bizStep: 'https://ref.gs1.org/cbv/BizStep-shipping', 'dkg:ual': captured.request.knowledgeAssetVmPublish.kaUal,
  };

  for (const filter of filters) {
    expect(await events({ ...filter, finalized: 'false' }), JSON.stringify(filter)).toEqual([row]);
    expect(await events(filter), JSON.stringify(filter)).toEqual([]);
  }

  const processed = await publisher.processNext('wallet-1');
  expect(processed, JSON.stringify(processed?.failure)).toMatchObject({ jobId: captureID, status: 'finalized' });

  for (const filter of filters) {
    expect(await events(filter), JSON.stringify(filter)).toEqual([row]);
    // The publication takes the asset out of shared memory.
    expect(await events({ ...filter, finalized: 'false' }), JSON.stringify(filter)).toEqual([]);
  }
}, 120_000);

it('gives an event captured without an eventID one that finds it again', async () => {
  const epc = 'urn:epc:id:sgtin:4012345.011111.1002';
  await request('POST', '/api/epcis/capture', { epcisDocument: { public: {
    '@context': { '@vocab': 'https://gs1.github.io/EPCIS/', type: '@type', eventID: '@id' },
    type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2024-03-02T08:00:00Z',
    epcisBody: { eventList: [{
      type: 'ObjectEvent', eventTime: '2024-03-02T08:00:00Z', eventTimeZoneOffset: '+00:00', action: 'OBSERVE', epcList: [epc],
    }] },
  } } });

  const [row] = await events({ epc, finalized: 'false' });
  expect(row.eventID).toMatch(/^uuid:/);
  expect(await events({ eventID: row.eventID, finalized: 'false' })).toEqual([row]);
}, 120_000);
