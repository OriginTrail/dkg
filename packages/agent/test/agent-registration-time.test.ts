// SPDX-License-Identifier: Apache-2.0

/**
 * The time a node's own profile gives its agent's registration. How a node
 * keeps the times it receives is in `agent-profile-updates.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { DKGPublisher } from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { storeAgentProfileQuads } from '../src/agent-profile-updates.js';
import { AgentRegistryMethods } from '../src/dkg-agent-registry.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { ProfileManager } from '../src/profile-manager.js';
import { AGENT_REGISTRY_GRAPH, buildAgentProfile } from '../src/profile.js';

const WALLET = '0x00000000000000000000000000000000000000ab';
const AGENT = `did:dkg:agent:${WALLET}`;
const REGISTRATION = `${AGENT}/.well-known/genid/registration`;
const AT_TIME = 'http://www.w3.org/ns/prov#atTime';
const LAST_SEEN = 'https://dkg.network/ontology#lastSeen';
const CREATED_AT = '2026-10-01T08:00:00.000Z';
const START = Date.parse('2026-10-30T12:00:00.000Z');
const HEARTBEAT_MS = 20 * 60_000;

describe('the registration time of a node\'s own profile', () => {
  let store: OxigraphStore;
  let publisher: DKGPublisher;
  let localAgents: Map<string, { createdAt: string; workspaceEncryptionKeys: [] }>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: START });
    store = new OxigraphStore();
    publisher = new DKGPublisher({ store, chain: new NoChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair() });
    localAgents = new Map([[WALLET, { createdAt: CREATED_AT, workspaceEncryptionKeys: [] }]]);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await store.close();
  });

  /** One run of the node: `publishProfile` as the agent runs it, over the real profile manager and store. */
  function startNode(): () => Promise<unknown> {
    const agent = {
      wallet: { keypair: { publicKey: new Uint8Array(32) } },
      config: { name: 'Agent' },
      node: { peerId: 'peer-1', multiaddrs: [] },
      defaultAgentAddress: WALLET,
      localAgents,
      subscribedContextGraphs: new Map(),
      log: { info: () => undefined },
      profileManager: new ProfileManager(publisher, store),
      broadcastAgentProfile: async () => undefined,
    };
    return () => AgentRegistryMethods.prototype.publishProfileImpl.call(agent as unknown as DKGAgent);
  }
  async function values(subject: string, predicate: string): Promise<string[]> {
    const result = await store.query(`SELECT ?o WHERE { GRAPH <${AGENT_REGISTRY_GRAPH}> { <${subject}> <${predicate}> ?o } }`);
    return result.type === 'bindings' ? result.bindings.map((row) => row['o']!.slice(1, -1)) : [];
  }
  const receive = (time: string, beforeInsert: () => Promise<unknown> = async () => undefined) => storeAgentProfileQuads(
    store,
    [{ subject: REGISTRATION, predicate: AT_TIME, object: `"${time}"`, graph: AGENT_REGISTRY_GRAPH }],
    async (quads) => { await beforeInsert(); await store.insert(quads); return quads; },
    { syncPage: true },
  );
  const pause = (ms = 50) => new Promise((resolve) => { setTimeout(resolve, ms); });

  it('is when the default agent was created, across heartbeats and a restart, while lastSeen moves on', async () => {
    for (let run = 0; run < 2; run += 1) {
      const publishProfile = startNode();
      for (let beat = 0; beat < 2; beat += 1) {
        vi.setSystemTime(Date.now() + HEARTBEAT_MS);
        await publishProfile();
        expect(await values(REGISTRATION, AT_TIME)).toEqual([CREATED_AT]);
        expect(await values(AGENT, LAST_SEEN)).toEqual([new Date().toISOString()]);
      }
    }
  });

  it('is an earlier time the network knows, from another node of the wallet', async () => {
    const publishProfile = startNode();
    await publishProfile();
    await receive('2026-09-01T08:00:00.000Z');
    await publishProfile();
    expect(await values(REGISTRATION, AT_TIME)).toEqual(['2026-09-01T08:00:00.000Z']);
    await receive('2026-10-20T08:00:00.000Z');
    await publishProfile();
    expect(await values(REGISTRATION, AT_TIME)).toEqual(['2026-09-01T08:00:00.000Z']);
  });

  it('is never lost to a sync page that crosses a heartbeat', async () => {
    const earlier = '2026-09-01T08:00:00.000Z';
    const publishProfile = startNode();
    await publishProfile();

    // The heartbeat reads the times before the page stores its own, and goes on after.
    const clear = store.deleteBySubjectPrefix.bind(store);
    let heartbeat: Promise<unknown> | undefined;
    vi.spyOn(store, 'deleteBySubjectPrefix').mockImplementation(async (...args) => { await pause(); return clear(...args); });
    const remove = store.delete.bind(store);
    vi.spyOn(store, 'delete').mockImplementation(async (...args) => {
      await Promise.race([heartbeat, pause(500)]);
      return remove(...args);
    });
    await receive(earlier, async () => { heartbeat = publishProfile(); await pause(); });
    await heartbeat;
    vi.restoreAllMocks();
    expect(await values(REGISTRATION, AT_TIME)).toEqual([earlier]);
  });

  it('settles at the next heartbeat when a page came in while the profile was being stored', async () => {
    const earlier = '2026-09-01T08:00:00.000Z';
    const publishProfile = startNode();
    const publish = publisher.publish.bind(publisher);
    vi.spyOn(publisher, 'publish').mockImplementationOnce(async (options) => { await receive(earlier); return publish(options); });
    await publishProfile();
    expect(await values(REGISTRATION, AT_TIME)).toContain(earlier);
    await publishProfile();
    expect(await values(REGISTRATION, AT_TIME)).toEqual([earlier]);
  });

  it.each(['', 'unknown', '1970-01-01T00:00:00.000Z', '2027-10-01T08:00:00.000Z'])(
    'is the time of the first profile, and stays, when the saved one is "%s"',
    async (createdAt) => {
      localAgents.get(WALLET)!.createdAt = createdAt;
      const publishProfile = startNode();
      await publishProfile();
      vi.setSystemTime(START + HEARTBEAT_MS);
      await publishProfile();
      expect(await values(REGISTRATION, AT_TIME)).toEqual([new Date(START).toISOString()]);
    },
  );

  it('is the saved one when the store cannot be read for an earlier one', async () => {
    const publishProfile = startNode();
    vi.spyOn(store, 'query').mockRejectedValue(new Error('store is busy'));
    await publishProfile();
    vi.restoreAllMocks();
    expect(await values(REGISTRATION, AT_TIME)).toEqual([CREATED_AT]);
  });

  it('is the time a profile is built when none is given', () => {
    const { quads } = buildAgentProfile({ peerId: 'peer-1', name: 'Agent', skills: [], agentAddress: WALLET });
    expect(quads.filter((row) => row.predicate === AT_TIME)).toEqual([
      { subject: REGISTRATION, predicate: AT_TIME, object: `"${new Date(START).toISOString()}"`, graph: AGENT_REGISTRY_GRAPH },
    ]);
  });
});
