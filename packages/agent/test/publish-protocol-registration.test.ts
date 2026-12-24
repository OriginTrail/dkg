/**
 * The legacy publish protocol (/dkg/10.0.0/publish) is not served. Publishing
 * moved to the V10 lifecycle and StorageACK, and no node sends on the old
 * protocol, so a started node does not register it and a peer that asks for it
 * is refused when the protocol is selected. Tentative publishes that an earlier
 * version journaled are still restored at start, so they can be confirmed on
 * chain or expire and be removed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { PROTOCOL_PUBLISH, PROTOCOL_SYNC, contextGraphDataUri, encodePublishRequest } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/dkg-agent.js';

const agents: DKGAgent[] = [];
const directories: string[] = [];

async function startedNode(name: string, nodeRole: 'core' | 'edge', dataDir?: string): Promise<DKGAgent> {
  const agent = await DKGAgent.create({
    name,
    nodeRole,
    listenHost: '127.0.0.1',
    listenPort: 0,
    chainAdapter: new MockChainAdapter('mock:31337'),
    store: new OxigraphStore(),
    randomSamplingUseWorkerThread: false,
    ...(dataDir ? { dataDir } : {}),
  });
  agents.push(agent);
  await agent.start();
  return agent;
}

function tcpAddress(agent: DKGAgent): string {
  return agent.multiaddrs.find((address) => address.includes('/tcp/') && !address.includes('/p2p-circuit'))!;
}

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.stop().catch(() => undefined)));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function noChainEntry(createdAt: number, interrupted = false) {
  return {
    ual: 'did:dkg:mock:31337/0x0000000000000000000000000000000000000001/5',
    contextGraphId: 'no-chain-shutdown', expectedPublisherAddress: '0x0000000000000000000000000000000000000001',
    expectedMerkleRoot: `0x${'bc'.repeat(32)}`, expectedStartKAId: '5', expectedEndKAId: '5',
    expectedChainId: 'mock:31337', rootEntities: ['urn:no-chain:pending'], createdAt,
    ...(interrupted ? { awaitingConfirmationRecovery: true } : {}),
  };
}

describe('the legacy publish protocol', () => {
  it.each(['core', 'edge'] as const)('is not served by a started %s node', async (nodeRole) => {
    const agent = await startedNode(`LegacyPublishProtocol-${nodeRole}`, nodeRole);
    const protocols = agent.node.libp2p.getProtocols();
    // The same start registers the node's other protocol handlers, so this is
    // not a registration still to come.
    expect(protocols).toContain(PROTOCOL_SYNC);
    expect(protocols).not.toContain(PROTOCOL_PUBLISH);
  });

  it('is refused at protocol selection when a connected peer asks for it', async () => {
    const core = await startedNode('LegacyPublishProtocolCore', 'core');
    const edge = await startedNode('LegacyPublishProtocolEdge', 'edge');
    await edge.connectTo(tcpAddress(core));
    // A well-formed request: a node that served the protocol would answer it.
    const request = encodePublishRequest({
      ual: 'did:dkg:mock:31337/0x0000000000000000000000000000000000000001/1',
      nquads: new TextEncoder().encode(''),
      contextGraphId: 'legacy-publish-protocol-test',
      kas: [],
      publisherIdentity: new Uint8Array(32),
      publisherAddress: '0x0000000000000000000000000000000000000001',
      startKAId: 1,
      endKAId: 1,
      chainId: 'mock:31337',
      publisherSignatureR: new Uint8Array(32),
      publisherSignatureVs: new Uint8Array(32),
    });
    await expect(edge.router.send(core.peerId, PROTOCOL_PUBLISH, request, 10_000))
      .rejects.toThrow(/protocol/i);
  }, 60_000);

  it('exits naturally after stopping protected backfill and restores the hold on restart', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-publish-shutdown-'));
    directories.push(dataDir);
    await writeFile(join(dataDir, 'pending-publishes.json'), JSON.stringify([{
      ual: 'did:dkg:mock:31337/0x0000000000000000000000000000000000000001/4',
      contextGraphId: 'shutdown-recovery', expectedPublisherAddress: '0x0000000000000000000000000000000000000001',
      expectedMerkleRoot: `0x${'ab'.repeat(32)}`, expectedStartKAId: '4', expectedEndKAId: '4',
      expectedChainId: 'mock:31337', rootEntities: [], createdAt: Date.now() - 7_200_000,
      awaitingConfirmationRecovery: true,
    }]));
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--experimental-sqlite', '--import', 'tsx', fileURLToPath(new URL('./_helpers/pending-publish-shutdown-child.ts', import.meta.url)), dataDir],
      { cwd: fileURLToPath(new URL('../../..', import.meta.url)), timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
    expect(stdout).toContain('stopped-recovery-0');
    expect(stdout).toContain('stopped-recovery-1');
    const rows = JSON.parse(await readFile(join(dataDir, 'pending-publishes.json'), 'utf8'));
    expect(rows).toHaveLength(1);
    expect(rows[0].awaitingConfirmationRecovery).toBe(true);
  }, 30_000);

  it('exits naturally with blockchain disabled and an unexpired pending journal', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-no-chain-armed-shutdown-'));
    directories.push(dataDir);
    const entry = noChainEntry(Date.now());
    await writeFile(join(dataDir, 'pending-publishes.json'), JSON.stringify([entry]));
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--experimental-sqlite', '--import', 'tsx', fileURLToPath(new URL('./_helpers/pending-publish-shutdown-child.ts', import.meta.url)), dataDir, 'none'],
      { cwd: fileURLToPath(new URL('../../..', import.meta.url)), timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
    expect(stdout).toContain('stopped-no-chain-0');
    expect(stdout).toContain('stopped-no-chain-1');
    expect(JSON.parse(await readFile(join(dataDir, 'pending-publishes.json'), 'utf8'))).toEqual([entry]);
  }, 30_000);

  it('drains no-chain active expiry before closing the store', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-no-chain-active-shutdown-'));
    directories.push(dataDir);
    const entry = noChainEntry(Date.now() - 7_200_000, true);
    await writeFile(join(dataDir, 'pending-publishes.json'), JSON.stringify([entry]));
    const store = new OxigraphStore();
    await store.insert([{ subject: 'urn:no-chain:pending', predicate: 'urn:p', object: '"expired"',
      graph: contextGraphDataUri(entry.contextGraphId) }]);
    let release!: () => void; let entered!: () => void;
    const cleanup = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const query = store.query.bind(store); const close = store.close.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (...args) => {
      if (args[0].includes(entry.ual) && args[0].includes('SELECT ?status')) { entered(); await cleanup; }
      return query(...args);
    });
    const presentAtClose: boolean[] = [];
    const closed = vi.spyOn(store, 'close').mockImplementation(async () => {
      const result = await query('ASK { GRAPH ?g { <urn:no-chain:pending> <urn:p> "expired" } }');
      if (result.type === 'boolean') presentAtClose.push(result.value);
      await close();
    });
    const agent = await DKGAgent.create({ name: 'NoChainActiveExpiryShutdown', nodeRole: 'edge',
      listenHost: '127.0.0.1', listenPort: 0, chainAdapter: new MockChainAdapter('none'),
      store, randomSamplingUseWorkerThread: false, dataDir });
    agents.push(agent);
    let stopping: Promise<void> | undefined;
    try {
      await agent.start(); await started;
      let stopped = false;
      stopping = agent.stop().then(() => { stopped = true; });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(stopped).toBe(false); expect(closed).not.toHaveBeenCalled();
      release(); await stopping;
      expect(presentAtClose).toEqual([false]);
      expect(JSON.parse(await readFile(join(dataDir, 'pending-publishes.json'), 'utf8'))).toEqual([]);
    } finally { release(); await stopping; }
  }, 30_000);

  it('expires an interrupted recovery hold when restarted with blockchain disabled', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-no-chain-publish-journal-'));
    directories.push(dataDir);
    const journalFile = join(dataDir, 'pending-publishes.json');
    const store = new OxigraphStore();
    const ual = 'did:dkg:mock:31337/0x0000000000000000000000000000000000000001/3';
    await store.insert([{ subject: 'urn:interrupted:entity', predicate: 'urn:p', object: '"expired"',
      graph: contextGraphDataUri('interrupted') }]);
    await writeFile(journalFile, JSON.stringify([{
      ual, contextGraphId: 'interrupted', expectedPublisherAddress: '0x0000000000000000000000000000000000000001',
      expectedMerkleRoot: `0x${'ab'.repeat(32)}`, expectedStartKAId: '3', expectedEndKAId: '3',
      expectedChainId: 'mock:31337', rootEntities: ['urn:interrupted:entity'],
      createdAt: Date.now() - 2 * 60 * 60_000, awaitingConfirmationRecovery: true,
    }]));
    const agent = await DKGAgent.create({ name: 'NoChainPublishRecovery', nodeRole: 'edge',
      listenHost: '127.0.0.1', listenPort: 0, chainAdapter: new MockChainAdapter('none'),
      store, randomSamplingUseWorkerThread: false, dataDir });
    agents.push(agent);
    await agent.start();
    let journal: unknown[] = [ual];
    for (let attempt = 0; attempt < 200; attempt++) {
      journal = JSON.parse(await readFile(journalFile, 'utf8')) as unknown[];
      if (journal.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(journal).toEqual([]);
    await expect(store.query('ASK { GRAPH ?g { <urn:interrupted:entity> <urn:p> "expired" } }'))
      .resolves.toMatchObject({ value: false });
  }, 60_000);

  it('still restores tentative publishes journaled by an earlier version', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-legacy-publish-journal-'));
    directories.push(dataDir);
    const journalFile = join(dataDir, 'pending-publishes.json');
    const entry = (ual: string, createdAt: number) => ({
      ual,
      contextGraphId: 'legacy-publish-journal',
      expectedPublisherAddress: '0x0000000000000000000000000000000000000001',
      expectedMerkleRoot: `0x${'ab'.repeat(32)}`,
      expectedStartKAId: '1',
      expectedEndKAId: '1',
      expectedChainId: 'mock:31337',
      rootEntities: ['urn:legacy-publish-journal:entity'],
      createdAt,
    });
    const fresh = entry('did:dkg:mock:31337/0x0000000000000000000000000000000000000001/1', Date.now() - 60_000);
    const expired = entry('did:dkg:mock:31337/0x0000000000000000000000000000000000000001/2', Date.now() - 2 * 60 * 60_000);
    await writeFile(journalFile, JSON.stringify([fresh, expired]));

    await startedNode('LegacyPublishJournal', 'edge', dataDir);

    // Restoring schedules overdue cleanup, then leaves only the fresh entry
    // in the journal after that cleanup settles.
    let journal: Array<{ ual: string }> = [];
    for (let attempt = 0; attempt < 200; attempt++) {
      journal = JSON.parse(await readFile(journalFile, 'utf8')) as Array<{ ual: string }>;
      if (journal.length === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(journal.map((restored) => restored.ual)).toEqual([fresh.ual]);
  }, 60_000);
});
