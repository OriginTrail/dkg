// SPDX-License-Identifier: Apache-2.0
/**
 * What somebody learns from the bell and an open page when an agent asks to join, is let in or is declined.
 * These messages wait for a node that is off, so they arrive in the first second after its next start.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DKGEvent, TypedEventBus } from '@origintrail-official/dkg-core';
import { DashboardDB } from '@origintrail-official/dkg-node-ui';
import type { DkgConfig } from '../src/config.js';
import { registerJoinNotifications } from '../src/daemon/join-notifications.js';
import { resolveShutdownPolicy } from '../src/daemon/shutdown-policy.js';
import { createFakeDaemonAgent } from './_helpers/daemon-boot-doubles.js';
import {
  closeDashboardDbFromAgentCreateArg,
  daemonWiringMocks as mocks,
  installDaemonLifecycleWiringFixture,
  runDaemonInner,
} from './helpers/daemon-lifecycle-wiring.js';

vi.mock('../src/vector-store.js', async original => ({
  ...await original<typeof import('../src/vector-store.js')>(), VectorStore: class {},
}));

const AGENT = `0x${'ab'.repeat(20)}`;
const GRAPH = `0x${'cd'.repeat(20)}/team`;
const JOIN_EVENTS = [
  [DKGEvent.JOIN_REQUEST_RECEIVED, { contextGraphId: GRAPH, agentAddress: AGENT, agentName: 'Ada' }],
  [DKGEvent.JOIN_APPROVED, { contextGraphId: GRAPH, agentAddress: AGENT }],
  [DKGEvent.JOIN_REJECTED, { contextGraphId: GRAPH, agentAddress: AGENT, reason: 'full', source: 'curator' }],
] as const;
const SHORT_GRAPH = '0xcdcdcd...team';
const TOLD = [
  { type: 'join_request', message: `Ada wants to join project ${SHORT_GRAPH}` },
  { type: 'join_approved', message: `You have been approved to join project ${SHORT_GRAPH}` },
  { type: 'join_rejected', message: `Your request to join project ${SHORT_GRAPH} was declined by the curator.` },
];

describe('joins on the bell and on open pages', () => {
  let dir: string;
  let dashboard: DashboardDB;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dkg-join-notifications-'));
    dashboard = new DashboardDB({ dataDir: dir });
  });
  afterEach(async () => {
    dashboard.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('saves one notification of the graph for each and tells the open pages', () => {
    const eventBus = new TypedEventBus();
    const sent: unknown[] = [];
    registerJoinNotifications({
      eventBus, dashboard,
      broadcast: (event, payload) => sent.push([event, payload]),
      emitNotification: (event) => sent.push(['notification', event]),
    });
    for (const [event, data] of JOIN_EVENTS) eventBus.emit(event, data);

    const saved = dashboard.db.prepare('SELECT type, message, context_graph_id AS graph, meta FROM notifications ORDER BY id').all() as
      Array<{ type: string; message: string; graph: string; meta: string }>;
    expect(saved).toMatchObject(TOLD.map((told) => ({ ...told, graph: GRAPH })));
    const asking = { contextGraphId: GRAPH, agentAddress: AGENT, agentName: 'Ada' };
    const answered = { contextGraphId: GRAPH, agentAddress: AGENT };
    expect(saved.map(({ meta }) => JSON.parse(meta))).toEqual([asking, answered, answered]);
    expect(sent).toEqual([
      ['join_request', asking], ['notification', { contextGraphId: GRAPH, type: 'join_request' }],
      ['join_approved', answered], ['notification', { contextGraphId: GRAPH, type: 'join_approved' }],
      ['join_rejected', answered], ['notification', { contextGraphId: GRAPH, type: 'join_rejected' }],
    ]);
  });
});

describe('a node that starts', () => {
  installDaemonLifecycleWiringFixture();

  it('keeps what arrives before its API is up', async () => {
    const signals = process.listeners('SIGTERM');
    const eventBus = new TypedEventBus();
    const agent = { ...createFakeDaemonAgent(), eventBus };
    const save = vi.spyOn(DashboardDB.prototype, 'insertNotification');
    agent.start.mockImplementationOnce(async () => {
      for (const [event, data] of JOIN_EVENTS) eventBus.emit(event, data);
    });
    mocks.agentCreate.mockResolvedValue(agent);
    mocks.loadNetworkConfig.mockResolvedValue({
      networkName: 'join test', genesisId: 'gnosis-mainnet', genesisVersion: 1, relays: [], defaultNodeRole: 'edge',
    });
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      await runDaemonInner(true, {
        name: 'join-test', networkConfig: 'mainnet-gnosis', nodeRole: 'edge', listenPort: 0, apiPort: 0,
        auth: { enabled: false }, promoteQueue: { enabled: false }, publisher: { enabled: false },
        telemetry: { enabled: false, metrics: { collectionEnabled: false } },
        autoUpdate: { enabled: false, source: 'monorepo' },
        chain: {
          type: 'evm', rpcUrl: 'http://127.0.0.1:1', chainId: 'evm:100',
          hubAddress: '0x1111111111111111111111111111111111111111',
        },
      } as DkgConfig, Date.now(), resolveShutdownPolicy(undefined));

      expect(save.mock.calls.map(([told]) => told)).toMatchObject(TOLD.map((told) => ({ ...told, contextGraphId: GRAPH })));
    } finally {
      const stop = process.listeners('SIGTERM').filter((fn) => !signals.includes(fn)).at(-1) as
        (() => Promise<void>) | undefined;
      await stop?.();
      closeDashboardDbFromAgentCreateArg(mocks.agentCreate.mock.calls[0]?.[0]);
    }
  }, 60_000);
});
