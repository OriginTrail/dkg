import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteChainEventLogStore, type SqliteChainEventLogRow } from '../src/index.js';
import { DashboardDB } from './helpers/dashboard-db.js';
// Test-only, like `DashboardDB`: the query is built in the chain package and
// planned here, so only the two together show which index answers it.
import { ChainEventDecoderRegistry } from '../../chain/src/chain-index/chain-event-decoders.js';
import { createChainIndexAuthorityPageSource } from
  '../../chain/src/chain-index/chain-index-authority-page.js';
import {
  contextGraphCreatedRow,
  contextGraphStorageInterface,
  contextGraphStorageRow,
} from '../../chain/test/helpers/context-graph-storage-rows.js';

const SCOPE = 'evm:31337:0xhub:0xstorage';
const STORAGE = `0x${'cd'.repeat(20)}`;
const OTHER_ADDRESS = `0x${'ef'.repeat(20)}`;
const FAMILY = 'context-graph-authority';
const HEAD = 250;
const hash = (seed: number): string => `0x${seed.toString(16).padStart(64, '0')}`;
const REGISTRATION = 'KnowledgeAssetRegisteredToContextGraph';

/** Two graphs, their registrations, and another contract's rows in between. */
function history(): SqliteChainEventLogRow[] {
  const rows = [
    contextGraphCreatedRow(STORAGE, 1, 7n),
    contextGraphCreatedRow(STORAGE, 2, 8n),
    contextGraphCreatedRow(OTHER_ADDRESS, 3, 7n),
  ];
  for (let block = 10; block < 240; block += 1) {
    const graph = block % 2 === 0 ? 7n : 8n;
    rows.push(contextGraphStorageRow(STORAGE, block, REGISTRATION, [graph, BigInt(block)]));
    rows.push({
      ...contextGraphStorageRow(OTHER_ADDRESS, block, REGISTRATION, [7n, BigInt(block)]),
      logIndex: 1,
    });
  }
  // Three signatures of graph 7, not in topic0 order: the answer is in log order.
  rows.push(contextGraphStorageRow(STORAGE, 241, 'ContextGraphDeactivated', [7n]));
  rows.push(contextGraphStorageRow(STORAGE, 242, 'AgentParticipantAdded', [7n, `0x${'55'.repeat(20)}`]));
  rows.push(contextGraphStorageRow(STORAGE, 243, 'ContextGraphDeactivated', [8n]));
  return rows;
}

describe('one graph\'s authority events over the SQLite log', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  });

  async function openLog(prepareDatabase: (db: DashboardDB) => void = () => {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'dkg-authority-read-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const db = new DashboardDB({ dataDir });
    cleanups.push(() => db.close());
    prepareDatabase(db);
    const store = new SqliteChainEventLogStore(db);
    await store.commit(SCOPE, undefined, {
      cursor: {
        lineage: hash(1),
        deploymentBlockNumber: 1,
        settledBlockNumber: HEAD,
        settledBlockHash: hash(HEAD),
        head: {
          number: HEAD, hash: hash(HEAD), timestampSeconds: 1_700_000_000, fetchedAtMs: 1_700_000_000_000,
        },
        topicSetVersion: 'v1',
      },
      rows: history(),
      coverage: [{
        family: FAMILY, address: STORAGE, coveredFromBlock: 1, coveredThroughBlock: HEAD, floorBlock: 1,
      }],
    });
    const registry = new ChainEventDecoderRegistry()
      .registerContextGraphAuthority(STORAGE, contextGraphStorageInterface)
      .registerContextGraphKnowledgeAssets(STORAGE, contextGraphStorageInterface);
    const pageSource = createChainIndexAuthorityPageSource({
      scope: SCOPE, store, registry, contractAddress: STORAGE, readBlockHash: async () => null,
    });
    /** One read of graph 7, with the statement it ran on `chain_events`. */
    const read = async () => {
      const prepared: string[] = [];
      const prepare = db.db.prepare.bind(db.db);
      const spy = vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
        prepared.push(sql);
        return prepare(sql);
      }) as typeof db.db.prepare);
      try {
        const events = await pageSource
          .readContextGraphEvents(7n, 1, HEAD, new AbortController().signal);
        return { events, sql: prepared.filter((text) => text.includes('FROM chain_events')) };
      } finally {
        spy.mockRestore();
      }
    };
    /** What the decoder claims from every row of the graph, topic0 unfiltered. */
    const unfiltered = async () => registry.decodeContextGraphAuthority(
      await store.readEvents(SCOPE, {
        fromBlockNumber: 1, throughBlockNumber: HEAD, addresses: [STORAGE], topic1: [hash(7)],
      }),
    );
    return { db, registry, read, unfiltered };
  }

  it('seeks the graph in the topic index instead of walking the block range', async () => {
    const { db, registry, read, unfiltered } = await openLog();

    const { events, sql } = await read();

    expect(events.map((event) => [event.blockNumber, event.name])).toEqual([
      [1, 'ContextGraphCreated'],
      [241, 'ContextGraphDeactivated'],
      [242, 'AgentParticipantAdded'],
    ]);
    expect(events).toEqual(await unfiltered());
    expect(sql).toHaveLength(1);
    expect(sql[0]).toContain('INDEXED BY idx_chain_events_scope_address_topic');
    const plan = db.db.prepare(`EXPLAIN QUERY PLAN ${sql[0]}`)
      .all(SCOPE, 1, HEAD, STORAGE, ...registry.topic0For(FAMILY, STORAGE), hash(7)) as Array<{ detail: string }>;
    const steps = plan.map((step) => step.detail).join('\n');
    expect(steps).toMatch(
      /USING INDEX idx_chain_events_scope_address_topic \(scope=\? AND address=\? AND topic0=\? AND topic1=\? AND block_number>\?/,
    );
    expect(steps).not.toContain('USING PRIMARY KEY');
  });

  it('gives the same events, unpinned, when the topic index is missing', async () => {
    const { read, unfiltered } = await openLog((db) => {
      db.db.exec('DROP INDEX idx_chain_events_scope_address_topic');
    });

    const { events, sql } = await read();

    expect(sql.filter((text) => text.includes('INDEXED BY'))).toEqual([]);
    expect(events).toHaveLength(3);
    expect(events).toEqual(await unfiltered());
  });
});
