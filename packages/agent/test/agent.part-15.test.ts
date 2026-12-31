import { describe, it, expect, beforeAll, afterAll, vi, DKGAgentWallet, buildAgentProfile, collectPublishableMultiaddrs, CclEvaluator, DiscoveryClient, ProfileManager, encrypt, decrypt, ed25519ToX25519Private, ed25519ToX25519Public, x25519SharedSecret, DKGAgent as RealDKGAgent, AGENT_REGISTRY_CONTEXT_GRAPH, parseCclPolicy, OxigraphStore, getGenesisQuads, computeNetworkId, PROTOCOL_SYNC, PROTOCOL_STORAGE_ACK, SYSTEM_CONTEXT_GRAPHS, DKG_ONTOLOGY, contextGraphDataGraphUri, contextGraphWorkspaceGraphUri, contextGraphMetaUri, sparqlString, DKGQueryEngine, sha256, EVMChainAdapter, MockChainAdapter, createEVMAdapter, getSharedContext, createProvider, takeSnapshot, revertSnapshot, HARDHAT_KEYS, mintTokens, ethers, tmpdir, mkdtemp, readFile, readdir, rm, join, fileURLToPath, _wrapAgentPublisherForSeal, CapturingContextGraphChainAdapter, AsyncSignerAddressContextGraphChainAdapter, SignerListContextGraphChainAdapter, PcaCuratedRegistrationChainAdapter, NonRegisteringACKChainAdapter, FlakyRegistrationACKChainAdapter, TransientIdentityFailureChainAdapter, BrandNewCoreTransientChainAdapter, PermanentProfileFailureChainAdapter, RetryPathPermanentFailureChainAdapter, ContextAuthorizedPublisherChainAdapter, buildSnapshotFactQuads, ReferenceEvaluator, loadYaml, CCL_FACT_NS, OperationalKeyOnlyPublishChainAdapter, ExternalOperationalKeyPublishChainAdapter, AddressOnlyExternalOperationalKeyPublishChainAdapter, AsyncAddressSignMessageAsPublishChainAdapter, GenericSignMessageExternalOperationalKeyPublishChainAdapter, MultiSignerGenericSignMessagePublishChainAdapter, SingleAddressMismatchedGenericSignMessagePublishChainAdapter, SingleSignerAdapterPublishChainAdapter, ReservingAuthorityContextGraphChainAdapter, type Quad, type ChainAdapter, type CreateOnChainContextGraphParams, type CreateOnChainContextGraphResult, type OnChainPublishResult, type V10PublishDirectParams } from './agent.shared';
import { createRollingSubscriptionPromotionRuntime, promoteDormantContextGraphSubscriptions } from '../src/context-graph-subscription-authority-recovery.js';
import { CoalescingRecurringTask } from '../src/coalescing-recurring-task.js';
import type { ContextGraphSubscriptionRecord } from '../src/dkg-agent-types.js';
import { createRollingPromotionFixture as createPromotionHarness, promotionSubscription } from './_helpers/rolling-subscription-promotion.js';

type DKGAgent = RealDKGAgent;
const DKGAgent = {
  async create(config: Parameters<typeof RealDKGAgent.create>[0]) {
    const agent = await RealDKGAgent.create({
      rfc64CatalogActivation: { enabled: false },
      // The checks look right after the start. So it settles every row first, also when the store answers over HTTP.
      contextGraphSubscriptionRehydrationAuthorityBudgetMs: 0,
      // Every test brings a chain adapter of its own, so of these only the time limit counts.
      chainConfig: { rpcUrl: 'http://127.0.0.1:0', hubAddress: ethers.ZeroAddress, authorityReadTimeoutMs: 30_000 },
      ...config,
    });
    // This file's synthetic persisted rows exercise persistence, caps and
    // ordering. Give them local-create provenance so the admission guard does
    // not turn those mechanics tests into remote-authority tests. The latter
    // have their own rehydration coverage in private-read-chain-authority.
    const rows = await config.contextGraphSubscriptionStore?.loadAll();
    for (const row of rows ?? []) {
      (agent as any).localContextGraphProvenance.recordLocalCreate(row.id);
    }
    return agent;
  },
};



let _fileSnapshot: string;

function createContextGraphPersistenceFixture() {
  const persisted = new Map<string, any>();
  const persistedMembers = new Map<string, any>();
  const subscriptionStore = {
    loadAll: async () => [...persisted.values()],
    save: async (record: any) => {
      persisted.set(record.id, { ...record });
    },
    delete: async (contextGraphId: string) => {
      persisted.delete(contextGraphId);
    },
  };
  const membershipStore = {
    upsert: async (record: any) => {
      persistedMembers.set(
        `${record.contextGraphId}|${record.principalType}|${record.principalId}`,
        { ...record },
      );
    },
    delete: async (contextGraphId: string, principalType: string, principalId: string) => {
      persistedMembers.delete(`${contextGraphId}|${principalType}|${principalId}`);
    },
  };
  return { persisted, persistedMembers, subscriptionStore, membershipStore };
}

async function createAgentWithContextGraphPersistence(
  name: string,
  fixture: ReturnType<typeof createContextGraphPersistenceFixture>,
) {
  return DKGAgent.create({
    name,
    listenHost: '127.0.0.1',
    chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
    contextGraphSubscriptionStore: fixture.subscriptionStore,
    contextGraphMembershipStore: fixture.membershipStore,
  });
}

beforeAll(async () => {
  _fileSnapshot = await takeSnapshot();
  const { hubAddress } = getSharedContext();
  const provider = createProvider();
  const coreOp = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
  await mintTokens(provider, hubAddress, HARDHAT_KEYS.DEPLOYER, coreOp.address, ethers.parseEther('50000000'));
});
afterAll(async () => {
  await revertSnapshot(_fileSnapshot);
});

describe('DKGAgent config — syncContextGraphs and queryAccess warning', () => {

    it('DKGAgentConfig accepts syncContextGraphs array', async () => {
      const agent = await DKGAgent.create({
        name: 'SyncConfigTest',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        syncContextGraphs: ['my-custom-contextGraph', 'another-contextGraph'],
      });
      expect(agent).toBeDefined();
      await agent.stop().catch(() => {});
    });


    it('adds runtime subscriptions to sync scope', async () => {
      const agent = await DKGAgent.create({
        name: 'RuntimeSyncScope',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
      });

      try {
        await agent.start();
        expect((agent as any).config.syncContextGraphs ?? []).not.toContain('runtime-contextGraph');
        expect(agent.getSyncContextGraphIds()).not.toContain('runtime-contextGraph');

        agent.subscribeToContextGraph('runtime-contextGraph');

        expect((agent as any).config.syncContextGraphs ?? []).toContain('runtime-contextGraph');
        const projectedScope = agent.getSyncContextGraphIds();
        expect(projectedScope).toContain('runtime-contextGraph');
        expect(Object.isFrozen(projectedScope)).toBe(true);
        expect(() => (projectedScope as string[]).push('status-reader-mutation')).toThrow();
        expect(agent.getSyncContextGraphIds()).not.toContain('status-reader-mutation');
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('does not add discovery subscriptions to sync scope when tracking is disabled', async () => {
      const agent = await DKGAgent.create({
        name: 'RuntimeSyncScopeNoTrack',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
      });

      try {
        await agent.start();
        expect((agent as any).config.syncContextGraphs ?? []).not.toContain('discovered-contextGraph');

        agent.subscribeToContextGraph('discovered-contextGraph', { trackSyncScope: false });

        expect((agent as any).config.syncContextGraphs ?? []).not.toContain('discovered-contextGraph');
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('persists runtime subscriptions and rehydrates them on restart', async () => {
      const fixture = createContextGraphPersistenceFixture();
      const { persisted, persistedMembers } = fixture;
      const agentA = await createAgentWithContextGraphPersistence('PersistedSubscriptionsA', fixture);

      let agentAPeerId = '';
      try {
        await agentA.start();
        agentAPeerId = agentA.peerId;
        agentA.subscribeToContextGraph('persisted-cg');
        agentA.markContextGraphSubscriptionState('persisted-cg', {
          synced: true,
          sharedMemorySynced: true,
          metaSynced: true,
          onChainId: '4660',
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      } finally {
        await agentA.stop().catch(() => {});
      }

      expect(persisted.get('persisted-cg')).toMatchObject({
        id: 'persisted-cg',
        subscribed: true,
        synced: true,
        sharedMemorySynced: true,
        metaSynced: true,
        onChainId: '4660',
        syncScoped: true,
      });
      expect(persistedMembers.get(`persisted-cg|node|${agentAPeerId}`)).toMatchObject({
        contextGraphId: 'persisted-cg',
        principalType: 'node',
        principalId: agentAPeerId,
        role: 'subscriber',
        status: 'active',
        source: 'subscription',
      });

      const agentB = await createAgentWithContextGraphPersistence('PersistedSubscriptionsB', fixture);
      const liveAuthority = vi.spyOn(agentB, 'resolveLiveOnChainAccessPolicyState')
        .mockResolvedValue({ kind: 'available', accessPolicy: 0 });

      try {
        await agentB.start();
        expect(agentB.getSubscribedContextGraphs().get('persisted-cg')).toMatchObject({
          subscribed: true,
          syncMode: 'always-on',
          synced: true,
          sharedMemorySynced: true,
          metaSynced: true,
          onChainId: '4660',
        });
        expect(liveAuthority).toHaveBeenCalled();
        expect((agentB as any).config.syncContextGraphs ?? []).toContain('persisted-cg');
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(persistedMembers.get(`persisted-cg|node|${agentB.peerId}`)).toMatchObject({
          contextGraphId: 'persisted-cg',
          principalType: 'node',
          principalId: agentB.peerId,
          status: 'active',
          source: 'rehydrated-subscription',
        });
      } finally {
        await agentB.stop().catch(() => {});
      }
    });


    it('keeps on-demand subscriptions process-local until explicitly promoted', async () => {
      const fixture = createContextGraphPersistenceFixture();
      const { persisted, persistedMembers } = fixture;
      const agentA = await createAgentWithContextGraphPersistence('OnDemandSubscriptionLifetimeA', fixture);

      try {
        await agentA.start();
        agentA.subscribeToContextGraph('selected-cg', { syncMode: 'on-demand' });
        agentA.markContextGraphSubscriptionState('selected-cg', {
          synced: true,
          sharedMemorySynced: true,
          metaSynced: true,
        });
        (agentA as any).persistContextGraphSubscription('selected-cg');
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(agentA.getSubscribedContextGraphs().get('selected-cg')).toMatchObject({
          subscribed: true,
          syncMode: 'on-demand',
          synced: true,
        });
        expect(persisted.has('selected-cg')).toBe(false);
        expect(persistedMembers.has(`selected-cg|node|${agentA.peerId}`)).toBe(false);
      } finally {
        await agentA.stop().catch(() => {});
      }

      const agentB = await createAgentWithContextGraphPersistence('OnDemandSubscriptionLifetimeB', fixture);
      try {
        await agentB.start();
        expect(agentB.getSubscribedContextGraphs().get('selected-cg')).toBeUndefined();

        agentB.subscribeToContextGraph('selected-cg', { syncMode: 'on-demand' });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(persistedMembers.has(`selected-cg|node|${agentB.peerId}`)).toBe(false);

        agentB.subscribeToContextGraph('selected-cg', { syncMode: 'always-on' });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(persisted.get('selected-cg')).toMatchObject({
          id: 'selected-cg',
          subscribed: true,
          synced: false,
        });
        expect(agentB.getSubscribedContextGraphs().get('selected-cg')?.syncMode).toBe('always-on');
        expect(persistedMembers.get(`selected-cg|node|${agentB.peerId}`)).toMatchObject({
          contextGraphId: 'selected-cg',
          principalType: 'node',
          principalId: agentB.peerId,
          status: 'active',
          source: 'subscription',
        });

        // A later UI open is on-demand, but must not silently downgrade an
        // operator's explicit always-on choice.
        agentB.subscribeToContextGraph('selected-cg', { syncMode: 'on-demand' });
        expect(agentB.getSubscribedContextGraphs().get('selected-cg')?.syncMode).toBe('always-on');
      } finally {
        await agentB.stop().catch(() => {});
      }
    });


    it('preserves dormant durable intent when an edge opens the graph on demand', async () => {
      const fixture = createContextGraphPersistenceFixture();
      const { persisted, persistedMembers } = fixture;
      const activeId = 'durable-a-active';
      const dormantId = 'durable-z-dormant';
      for (const id of [activeId, dormantId]) {
        persisted.set(id, {
          id,
          name: id,
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
          syncScoped: true,
        });
      }

      const agentA = await DKGAgent.create({
        name: 'DormantDurableIntentA',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: fixture.subscriptionStore,
        contextGraphMembershipStore: fixture.membershipStore,
        maxRehydratedContextGraphSubscriptions: 1,
      });

      try {
        await agentA.start();
        expect(agentA.getSubscribedContextGraphs().get(activeId)?.syncMode).toBe('always-on');
        expect(agentA.getSubscribedContextGraphs().get(dormantId)).toBeUndefined();
        expect(agentA.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          activated: 1,
          dormant: 1,
          dormantIds: [dormantId],
        });

        // Opening a capped durable row is expressed by the UI as on-demand.
        // The agent must recover the stored always-on intent instead of
        // downgrading it and later deleting it from the durable store.
        const selected = agentA.subscribeToContextGraph(dormantId, { syncMode: 'on-demand' });
        expect(selected.syncMode).toBe('always-on');
        expect(agentA.getSubscribedContextGraphs().get(dormantId)).toMatchObject({
          subscribed: true,
          syncMode: 'always-on',
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(persisted.get(dormantId)).toMatchObject({
          id: dormantId,
          subscribed: true,
          syncScoped: true,
        });
        expect(persistedMembers.get(`${dormantId}|node|${agentA.peerId}`)).toMatchObject({
          contextGraphId: dormantId,
          status: 'active',
          source: 'subscription',
        });
        expect(agentA.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          activated: 2,
          dormant: 0,
          dormantIds: [],
        });
      } finally {
        await agentA.stop().catch(() => {});
      }

      const agentB = await DKGAgent.create({
        name: 'DormantDurableIntentB',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: fixture.subscriptionStore,
        contextGraphMembershipStore: fixture.membershipStore,
        maxRehydratedContextGraphSubscriptions: 0,
      });
      try {
        await agentB.start();
        expect(agentB.getSubscribedContextGraphs().get(dormantId)).toMatchObject({
          subscribed: true,
          syncMode: 'always-on',
        });
      } finally {
        await agentB.stop().catch(() => {});
      }
    });


    it('promotes an existing on-demand selection when the node creates the graph', async () => {
      const fixture = createContextGraphPersistenceFixture();
      const { persisted, persistedMembers } = fixture;
      const contextGraphId = 'selected-then-created-cg';
      const agent = await createAgentWithContextGraphPersistence('OnDemandCreatePromotion', fixture);

      try {
        await agent.start();
        agent.subscribeToContextGraph(contextGraphId, { syncMode: 'on-demand' });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(persisted.has(contextGraphId)).toBe(false);

        await agent.createContextGraph({
          id: contextGraphId,
          name: 'Selected then created',
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(agent.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
          subscribed: true,
          syncMode: 'always-on',
          synced: true,
          metaSynced: true,
        });
        expect(persisted.get(contextGraphId)).toMatchObject({
          id: contextGraphId,
          subscribed: true,
          synced: true,
          metaSynced: true,
          syncScoped: true,
        });
        expect(persistedMembers.get(`${contextGraphId}|node|${agent.peerId}`)).toMatchObject({
          contextGraphId,
          principalType: 'node',
          principalId: agent.peerId,
          status: 'active',
          source: 'subscription',
        });
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('persists a Core hosting obligation without persisting its on-demand member intent', async () => {
      const persisted = new Map<string, any>();
      const subscriptionStore = {
        loadAll: async () => [...persisted.values()],
        save: async (record: any) => {
          persisted.set(record.id, { ...record });
        },
        delete: async (contextGraphId: string) => {
          persisted.delete(contextGraphId);
        },
      };
      const localCgId = 'selected-hosted-cg';

      const agentA = await DKGAgent.create({
        name: 'OnDemandCoreHostA',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
        nodeRole: 'core',
      });
      try {
        await agentA.start();
        agentA.subscribeToContextGraph(localCgId, { syncMode: 'on-demand' });
        // The member subscription is bound to its on-chain graph: core
        // hosting joins a bound row, and never binds an unbound one.
        agentA.markContextGraphSubscriptionState(localCgId, {
          synced: true,
          sharedMemorySynced: true,
          metaSynced: true,
          onChainId: '14',
        });
        (agentA as any).chain.getContextGraphAccessPolicy = async () => 0;
        (agentA as any).chain.isContextGraphActiveOnChain = async () => true;

        await (agentA as any).recordCoreHostedPublicCg('14', localCgId);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(agentA.getSubscribedContextGraphs().get(localCgId)).toMatchObject({
          subscribed: true,
          syncMode: 'on-demand',
          synced: true,
          coreHosted: true,
          onChainId: '14',
        });
        expect(persisted.get(localCgId)).toMatchObject({
          id: localCgId,
          subscribed: false,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
          coreHosted: true,
          onChainId: '14',
          syncScoped: false,
        });
      } finally {
        await agentA.stop().catch(() => {});
      }

      const agentB = await DKGAgent.create({
        name: 'OnDemandCoreHostB',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
        nodeRole: 'core',
      });
      const liveAuthority = vi.spyOn(agentB, 'resolveLiveOnChainAccessPolicyState')
        .mockResolvedValue({ kind: 'available', accessPolicy: 0 });
      try {
        await agentB.start();
        expect(agentB.getSubscribedContextGraphs().get(localCgId)).toMatchObject({
          subscribed: false,
          syncMode: 'always-on',
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
          coreHosted: true,
          onChainId: '14',
        });
        expect(liveAuthority).toHaveBeenCalled();
        expect((agentB as any).config.syncContextGraphs ?? []).not.toContain(localCgId);
      } finally {
        await agentB.stop().catch(() => {});
      }
    });


    it('rehydrates persisted subscriptions without forcing sync scope', async () => {
      const subscriptionStore = {
        loadAll: async () => [{
          id: 'discovered-cg',
          name: 'Discovered CG',
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
          onChainId: '43981',
          syncScoped: false,
        }],
        save: async () => {},
        delete: async () => {},
      };

      const agent = await DKGAgent.create({
        name: 'PersistedSubscriptionsNoScope',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
      });
      const liveAuthority = vi.spyOn(agent, 'resolveLiveOnChainAccessPolicyState')
        .mockResolvedValue({ kind: 'available', accessPolicy: 0 });

      try {
        await agent.start();
        expect(agent.getSubscribedContextGraphs().get('discovered-cg')).toMatchObject({
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
          onChainId: '43981',
        });
        expect(liveAuthority).toHaveBeenCalled();
        expect((agent as any).config.syncContextGraphs ?? []).not.toContain('discovered-cg');
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('restores join-approved signer hints across restart, including capped dormant subscriptions', async () => {
      const localAgentAddress = new ethers.Wallet(HARDHAT_KEYS.CORE_OP).address;
      const pendingId = 'approved-a-pending';
      const confirmedId = 'approved-b-confirmed';
      const dormantId = 'approved-z-dormant';
      const confirmedOnChainHash = ethers.keccak256(ethers.toUtf8Bytes(confirmedId));
      const confirmedMeta = contextGraphMetaUri(confirmedId);
      const confirmedDelegation =
        `did:dkg:agent-delegation:${confirmedId}:${localAgentAddress.toLowerCase()}`;
      const subscriptionWrites: any[] = [];
      let agent!: DKGAgent;
      const subscriptionStore = {
        loadAll: async () => [
          // Reproduce the v10.0.6 poison: an unrelated empty peer promoted all
          // completion flags before the curator metadata arrived.
          { id: pendingId, subscribed: true, synced: true, sharedMemorySynced: true, metaSynced: true, syncScoped: true },
          { id: confirmedId, subscribed: true, synced: true, sharedMemorySynced: true, metaSynced: true, syncScoped: true },
          { id: dormantId, subscribed: true, synced: false, sharedMemorySynced: false, metaSynced: false, syncScoped: true },
        ],
        save: async (record: any) => { subscriptionWrites.push({ ...record }); },
        delete: async () => {},
      };
      const membershipStore = {
        loadAll: async () => {
          // Membership restoration runs after the network identity starts.
          // Install the persisted receiver binding at that boundary so the
          // registered-metadata proof exercises the real local peer id.
          await agent.store.insert([{
            subject: confirmedDelegation,
            predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER,
            object: sparqlString(agent.peerId),
            graph: confirmedMeta,
          }]);
          return [
            ...[pendingId, confirmedId, dormantId].map((contextGraphId, index) => ({
              contextGraphId,
              principalType: 'agent' as const,
              principalId: localAgentAddress,
              role: 'participant',
              status: 'active' as const,
              source: 'join-approved',
              metadata: { curatorPeerId: `12D3KooWRestartCurator${index}` },
              firstSeenAt: 100 + index,
              updatedAt: 200 + index,
            })),
            // A newer but non-local approval must not steer this node's signer.
            {
              contextGraphId: pendingId,
              principalType: 'agent' as const,
              principalId: ethers.Wallet.createRandom().address,
              role: 'participant',
              status: 'active' as const,
              source: 'join-approved',
              updatedAt: 999,
            },
            // Only explicit join-approved facts carry the bootstrap signer hint.
            {
              contextGraphId: pendingId,
              principalType: 'agent' as const,
              principalId: localAgentAddress,
              role: 'participant',
              status: 'active' as const,
              source: 'allowed-agent',
              updatedAt: 1_000,
            },
          ];
        },
        upsert: async () => {},
        delete: async () => {},
      };

      agent = await DKGAgent.create({
        name: 'ApprovedMembershipRestart',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
        contextGraphMembershipStore: membershipStore,
        maxRehydratedContextGraphSubscriptions: 2,
      });
      // Both active rows have complete private control-plane definitions, but
      // only the confirmed row currently authorizes this local agent. Definition
      // metadata alone must not make a stale join-approved row ready on restart.
      const pendingUri = contextGraphDataGraphUri(pendingId);
      const pendingMeta = contextGraphMetaUri(pendingId);
      const confirmedUri = contextGraphDataGraphUri(confirmedId);
      const confirmedCuratorPeerId = '12D3KooWRestartCurator1';
      await agent.store.insert([
        {
          subject: pendingUri,
          predicate: DKG_ONTOLOGY.RDF_TYPE,
          object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
          graph: pendingMeta,
        },
        {
          subject: pendingUri,
          predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY,
          object: sparqlString('private'),
          graph: pendingMeta,
        },
        {
          subject: pendingUri,
          predicate: DKG_ONTOLOGY.DKG_CREATOR,
          object: 'did:dkg:agent:12D3KooWRestartCuratorCreator',
          graph: pendingMeta,
        },
        {
          subject: pendingUri,
          predicate: DKG_ONTOLOGY.DKG_CURATOR,
          object: `did:dkg:agent:${localAgentAddress}`,
          graph: pendingMeta,
        },
        {
          subject: confirmedUri,
          predicate: DKG_ONTOLOGY.RDF_TYPE,
          object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
          graph: confirmedMeta,
        },
        {
          subject: confirmedUri,
          predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY,
          object: sparqlString('private'),
          graph: confirmedMeta,
        },
        {
          subject: confirmedUri,
          predicate: DKG_ONTOLOGY.DKG_CREATOR,
          object: `did:dkg:agent:${confirmedCuratorPeerId}`,
          graph: confirmedMeta,
        },
        {
          subject: confirmedUri,
          predicate: DKG_ONTOLOGY.DKG_CURATOR,
          object: `did:dkg:agent:${localAgentAddress}`,
          graph: confirmedMeta,
        },
        {
          subject: confirmedUri,
          predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
          object: sparqlString(localAgentAddress),
          graph: confirmedMeta,
        },
        {
          subject: confirmedUri,
          predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`,
          object: sparqlString('106'),
          graph: confirmedMeta,
        },
        {
          subject: confirmedUri,
          predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`,
          object: sparqlString(confirmedOnChainHash),
          graph: confirmedMeta,
        },
        {
          subject: confirmedDelegation,
          predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT,
          object: sparqlString(localAgentAddress),
          graph: confirmedMeta,
        },
        {
          subject: confirmedDelegation,
          predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT,
          object: sparqlString(String(Date.now() - 1_000)),
          graph: confirmedMeta,
        },
        {
          subject: confirmedDelegation,
          predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY,
          object: sparqlString(localAgentAddress),
          graph: confirmedMeta,
        },
      ]);
      await agent.writeRequesterJoinRequestState(confirmedId, localAgentAddress, {
        status: 'approved',
        requestGeneration: `0x${'12'.repeat(32)}`,
        curatorPeerId: confirmedCuratorPeerId,
        curatorAgentAddress: localAgentAddress.toLowerCase(),
        curatorAuthorityEra: '0',
      });

      try {
        // Rehydration starts the retrying recovery loop (#2832), which runs
        // this single attempt.
        const recoverPendingMetadata = vi.spyOn(agent, 'recoverPendingJoinApprovalMetadata');
        const resumePendingMetadata = vi.spyOn(agent, 'resumePendingJoinApprovalMetadata')
          .mockResolvedValue('completed');
        await agent.start();
        expect(agent.getDefaultAgentAddress()?.toLowerCase()).toBe(localAgentAddress.toLowerCase());

        const approvedByCg = (agent as any).localApprovedAgentByCG as Map<string, string>;
        const preferredByCg = (agent as any).preferredSyncPeers as Map<string, string>;
        expect(approvedByCg.get(pendingId)).toBe(localAgentAddress.toLowerCase());
        expect(approvedByCg.get(confirmedId)).toBe(localAgentAddress.toLowerCase());
        expect(approvedByCg.get(dormantId)).toBe(localAgentAddress.toLowerCase());
        expect(preferredByCg.get(pendingId)).toBe('12D3KooWRestartCurator0');
        expect(preferredByCg.get(confirmedId)).toBe('12D3KooWRestartCurator1');
        expect(preferredByCg.get(dormantId)).toBe('12D3KooWRestartCurator2');

        // A matching durable join approval restores only the restricted
        // pending-metadata bootstrap. It is visible as subscribed intent, but
        // does not enter periodic sync/VM scope or authorize ordinary reads.
        expect(agent.getSubscribedContextGraphs().get(pendingId)).toMatchObject({
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
          pendingMeta: true,
        });
        expect((agent as any).config.syncContextGraphs ?? []).not.toContain(pendingId);
        await expect(agent.canReadContextGraph(pendingId)).resolves.toBe(false);
        expect(recoverPendingMetadata).toHaveBeenCalledWith(pendingId, '12D3KooWRestartCurator0', undefined);
        expect(resumePendingMetadata).toHaveBeenCalledWith(
          pendingId,
          '12D3KooWRestartCurator0',
          undefined,
        );
        expect(agent.getSubscribedContextGraphs().get(confirmedId)).toMatchObject({
          subscribed: true,
          metaSynced: true,
          onChainId: '106',
          onChainHash: confirmedOnChainHash.toLowerCase(),
        });
        expect(agent.getSubscribedContextGraphs().get(confirmedId)?.pendingMeta).toBeUndefined();
        expect(recoverPendingMetadata).not.toHaveBeenCalledWith(
          confirmedId,
          '12D3KooWRestartCurator1',
          undefined,
        );
        expect(subscriptionWrites.filter((row) => row.id === confirmedId).at(-1)).toMatchObject({
          id: confirmedId,
          subscribed: true,
          metaSynced: true,
          onChainId: '106',
          onChainHash: confirmedOnChainHash.toLowerCase(),
        });
        expect(agent.getSubscribedContextGraphs().get(dormantId)).toBeUndefined();
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          activated: 2,
          dormantIds: [dormantId],
          dormantReasons: {
            activationCap: [dormantId],
            authorityDenied: [],
            authorityUnavailable: [],
            rehydrationDisabled: [],
            deactivated: [],
          },
        });

        // Even while capped/dormant, explicit activation can immediately pick
        // the approved local signer without waiting for another join decision.
        expect((await (agent as any).findLocalAgentForContextGraph(dormantId))?.toLowerCase())
          .toBe(localAgentAddress.toLowerCase());
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('keeps subscription rehydration best-effort when membership loading fails', async () => {
      const contextGraphId = 'approved-membership-load-failure';
      const subscriptionStore = {
        loadAll: async () => [{
          id: contextGraphId,
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
          syncScoped: true,
        }],
        save: async () => {},
        delete: async () => {},
      };
      const membershipStore = {
        loadAll: async () => { throw new Error('membership store unavailable'); },
        upsert: async () => {},
        delete: async () => {},
      };
      const agent = await DKGAgent.create({
        name: 'ApprovedMembershipLoadFailure',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
        contextGraphMembershipStore: membershipStore,
      });

      try {
        await agent.start();
        expect(agent.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
          subscribed: true,
          metaSynced: false,
        });
        expect(agent.getSubscribedContextGraphs().get(contextGraphId)?.pendingMeta).toBeUndefined();
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 1,
          activated: 1,
          dormant: 0,
        });
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('default rehydration deterministically activates 64 of a large persisted backlog (#997/#1180)', async () => {
      const rows = Array.from({ length: 173 }, (_, i) => ({
        id: `cap-cg-${String(i).padStart(3, '0')}`,
        name: `Cap CG ${i}`,
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
        syncScoped: true,
      }));
      const subscriptionStore = {
        loadAll: async () => rows,
        save: async () => {},
        delete: async () => {},
      };
      const agent = await DKGAgent.create({
        name: 'CapRehydration',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
      });
      try {
        await agent.start();
        const subs = agent.getSubscribedContextGraphs();
        // Only the default activation cap is wired into gossip/sync scope; the
        // rest stay persisted but dormant and are reported via diagnostics.
        const activated = rows.filter((r) => subs.get(r.id)?.subscribed === true).length;
        expect(activated).toBe(64);
        expect(subs.get('cap-cg-000')?.subscribed).toBe(true);
        expect(subs.get('cap-cg-063')?.subscribed).toBe(true);
        expect(subs.get('cap-cg-064')).toBeUndefined();
        expect(subs.get('cap-cg-172')).toBeUndefined();
        const inSyncScope = ((agent as any).config.syncContextGraphs ?? []).filter(
          (id: string) => id.startsWith('cap-cg-'),
        ).length;
        expect(inSyncScope).toBe(64);
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 173,
          systemExcluded: 0,
          hostedActivated: 0,
          hostedActivatedIds: [],
          activated: 64,
          dormant: 109,
          activationCap: 64,
          capDisabled: false,
          dormantIds: rows.slice(64).map((r) => r.id),
        });
        expect(await agent.clearContextGraphSubscriptions()).toBe(173);
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 0,
          hostedActivated: 0,
          hostedActivatedIds: [],
          activated: 0,
          dormant: 0,
          dormantIds: [],
        });
      } finally {
        await agent.stop().catch(() => {});
      }
    });

    it('uses deterministic id ordering when a custom rehydration cap is configured', async () => {
      const rows = [
        { id: 'cap-cg-c', name: 'C', subscribed: true, synced: false, sharedMemorySynced: false, metaSynced: false, syncScoped: true },
        { id: 'cap-cg-b', name: 'B', subscribed: true, synced: false, sharedMemorySynced: false, metaSynced: false, syncScoped: true },
        { id: 'cap-cg-a', name: 'A', subscribed: true, synced: false, sharedMemorySynced: false, metaSynced: false, syncScoped: true },
        { id: 'cap-cg-d', name: 'D', subscribed: true, synced: false, sharedMemorySynced: false, metaSynced: false, syncScoped: true },
      ];
      const subscriptionStore = {
        loadAll: async () => rows,
        save: async () => {},
        delete: async () => {},
      };
      const agent = await DKGAgent.create({
        name: 'CapRehydrationOrdering',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
        maxRehydratedContextGraphSubscriptions: 2,
      });
      try {
        await agent.start();
        const subs = agent.getSubscribedContextGraphs();
        expect(subs.get('cap-cg-a')?.subscribed).toBe(true);
        expect(subs.get('cap-cg-b')?.subscribed).toBe(true);
        expect(subs.get('cap-cg-c')).toBeUndefined();
        expect(subs.get('cap-cg-d')).toBeUndefined();
        expect(agent.getContextGraphSubscriptionRehydrationStatus()?.dormantIds).toEqual([
          'cap-cg-c',
          'cap-cg-d',
        ]);
      } finally {
        await agent.stop().catch(() => {});
      }
    });

    it('rolls a capped subscription into the next slot after safe readiness', async () => {
      const rows = [
        { id: 'rolling-cg-a', name: 'Rolling A', subscribed: true, synced: false, sharedMemorySynced: false, metaSynced: false, syncScoped: true },
        { id: 'rolling-cg-b', name: 'Rolling B', subscribed: true, synced: false, sharedMemorySynced: false, metaSynced: false, syncScoped: true },
      ];
      const subscriptionStore = {
        loadAll: async () => rows,
        save: async () => {},
        delete: async () => {},
      };
      const agent = await DKGAgent.create({
        name: 'RollingRehydration',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
        maxRehydratedContextGraphSubscriptions: 1,
      });
      try {
        await agent.start();
        expect(agent.getSubscribedContextGraphs().get('rolling-cg-a')?.subscribed).toBe(true);
        expect(agent.getSubscribedContextGraphs().get('rolling-cg-b')).toBeUndefined();
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          activated: 1,
          dormant: 1,
          dormantIds: ['rolling-cg-b'],
        });

        agent.setContextGraphSubscription('rolling-cg-a', {
          ...agent.getSubscribedContextGraphs().get('rolling-cg-a')!,
          synced: true,
          metaSynced: true,
        });

        await vi.waitFor(() => {
          expect(agent.getSubscribedContextGraphs().get('rolling-cg-b')?.subscribed).toBe(true);
        }, { timeout: 5_000, interval: 10 });
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          activated: 2,
          dormant: 0,
          dormantIds: [],
        });
      } finally {
        await agent.stop().catch(() => {});
      }
    });

    it.each(['save', 'prepare'] as const)('retries provisional activation %s failures after thirty seconds', async (failureStage) => {
      const row: ContextGraphSubscriptionRecord = { id: `rollback-${failureStage}`, subscribed: true, synced: false, syncScoped: true, onChainId: '7' };
      let persisted = row;
      const save = vi.fn(async (record: ContextGraphSubscriptionRecord) => {
        if (failureStage === 'save') throw new Error('store save failed');
        persisted = { ...record };
      });
      const agent = await DKGAgent.create({ name: 'RollingRollbackBackoff', chainAdapter: new MockChainAdapter(), contextGraphSubscriptionStore: {
        load: async () => persisted, loadAll: async () => [persisted], save, delete: async () => {},
      } });
      const host = agent as any;
      const reconcile = vi.spyOn(agent, 'reconcileRfc64CatalogResponsibilityV1').mockImplementation(async () => {
        if (failureStage === 'prepare') throw new Error('preparation failed');
      });
      vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority').mockResolvedValue({
        outcome: 'allowed', source: 'registered-chain', reason: 'open-context-graph', metadataBootstrap: 'eligible', onChainId: 8n,
      });
      await host.node.start();
      host.started = true;
      host.contextGraphSubscriptionRehydrationStatus = { rehydrationEnabled: true, activationCap: 1 };
      host.contextGraphSubscriptionRehydrationAccountedIds.add(row.id);
      host.contextGraphSubscriptionRehydrationPendingIds.add(row.id);
      host.contextGraphSubscriptionDormancyById.set(row.id, 'activationCap');
      const runtime = createRollingSubscriptionPromotionRuntime({ runPass: signal => agent.promoteDormantContextGraphSubscriptions(signal), onError: error => { throw error; } });
      host.contextGraphSubscriptionRehydrationPromotionRuntime = runtime;
      const attempts = failureStage === 'save' ? save : reconcile;
      vi.useFakeTimers();
      try {
        runtime.request();
        await vi.advanceTimersByTimeAsync(0);
        expect(attempts).toHaveBeenCalledTimes(1);
        expect(host.contextGraphSubscriptionRehydrationSlotIds.size).toBe(0);
        expect(agent.getSubscribedContextGraphs().has(row.id)).toBe(false);
        expect(host.contextGraphSubscriptionRehydrationPendingIds.has(row.id)).toBe(true);
        await vi.advanceTimersByTimeAsync(29_999);
        expect(attempts).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(29_999);
        expect(attempts).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toHaveBeenCalledTimes(3);
        expect(save).toHaveBeenCalledTimes(failureStage === 'prepare' ? 1 : 3);
        expect(persisted.onChainId).toBe(failureStage === 'prepare' ? '8' : '7');
        expect(reconcile).toHaveBeenCalledTimes(failureStage === 'prepare' ? 3 : 0);
      } finally {
        await runtime.close();
        vi.useRealTimers();
        await agent.stop();
        vi.restoreAllMocks();
      }
    });

    it.each(['external-wake', 'replacement'] as const)('preserves %s through a failed provisional binding save', async (scenario) => {
      const row = { id: 'held-rollback', subscribed: true, synced: false, syncScoped: true, onChainId: '7' };
      let rejectSave!: (error: Error) => void;
      const firstSave = new Promise<void>((_resolve, reject) => { rejectSave = reject; });
      const save = vi.fn(async () => { if (save.mock.calls.length === 1) await firstSave; throw new Error('store save failed'); });
      const agent = await DKGAgent.create({ name: 'RollingRollbackExternalWake', chainAdapter: new MockChainAdapter(), contextGraphSubscriptionStore: {
        load: async () => row, loadAll: async () => [row], save, delete: async () => {},
      } });
      const host = agent as any;
      const reconcile = vi.spyOn(agent, 'reconcileRfc64CatalogResponsibilityV1');
      vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority').mockResolvedValue({
        outcome: 'allowed', source: 'registered-chain', reason: 'open-context-graph', metadataBootstrap: 'eligible', onChainId: 8n,
      });
      await host.node.start();
      host.started = true;
      host.contextGraphSubscriptionRehydrationStatus = { rehydrationEnabled: true, activationCap: 1 };
      host.contextGraphSubscriptionRehydrationAccountedIds.add(row.id);
      host.contextGraphSubscriptionRehydrationPendingIds.add(row.id);
      host.contextGraphSubscriptionDormancyById.set(row.id, 'activationCap');
      const runtime = createRollingSubscriptionPromotionRuntime({ runPass: signal => agent.promoteDormantContextGraphSubscriptions(signal), onError: error => { throw error; } });
      host.contextGraphSubscriptionRehydrationPromotionRuntime = runtime;
      vi.useFakeTimers();
      try {
        runtime.request();
        await vi.advanceTimersByTimeAsync(0);
        expect(save).toHaveBeenCalledTimes(1);
        expect(host.contextGraphSubscriptionRehydrationSlotIds.has(row.id)).toBe(true);
        if (scenario === 'external-wake') {
          host.requestContextGraphSubscriptionPromotion(row.id);
          rejectSave(new Error('held save failed'));
          await vi.advanceTimersByTimeAsync(5_000);
          expect(save).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(29_999);
          expect(save).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(1);
          expect(save).toHaveBeenCalledTimes(3);
        } else {
          const replacement = agent.setContextGraphSubscription(row.id, promotionSubscription({ subscribed: true, onChainId: '9' }), { persist: false });
          rejectSave(new Error('held save failed'));
          await vi.advanceTimersByTimeAsync(0);
          await runtime.whenIdle();
          expect(host.subscribedContextGraphs.get(row.id)).toBe(replacement);
          expect(host.contextGraphSubscriptionRehydrationSlotIds.has(row.id)).toBe(true);
          expect(save).toHaveBeenCalledTimes(1);
        }
        expect(reconcile).not.toHaveBeenCalled();
      } finally {
        rejectSave(new Error('cleanup'));
        await runtime.close();
        vi.useRealTimers();
        await agent.stop();
        vi.restoreAllMocks();
      }
    });

    it('wakes rolling promotion after another recovery owner rolls back its provisional slot', async () => {
      const rows = new Map<string, ContextGraphSubscriptionRecord>([
        ['recovery-a', { id: 'recovery-a', subscribed: true, synced: false, syncScoped: true, onChainId: '7' }],
        ['pending-b', { id: 'pending-b', subscribed: true, synced: false, syncScoped: true, onChainId: '9' }],
        ['pending-c', { id: 'pending-c', subscribed: true, synced: false, syncScoped: true, onChainId: '10' }],
        ['pending-d', { id: 'pending-d', subscribed: true, synced: false, syncScoped: true, onChainId: '11' }],
      ]);
      let exposeRows = false;
      const save = vi.fn(async (record: ContextGraphSubscriptionRecord) => { rows.set(record.id, { ...record }); });
      const agent = await DKGAgent.create({ name: 'RecoveryRollbackWakesRolling', chainAdapter: new MockChainAdapter(), contextGraphSubscriptionStore: {
        load: async id => exposeRows ? rows.get(id) ?? null : null, loadAll: async () => exposeRows ? [...rows.values()] : [], save, delete: async id => { rows.delete(id); },
      } });
      const host = agent as any;
      let rejectPreparation!: (error: Error) => void;
      const preparation = new Promise<void>((_resolve, reject) => { rejectPreparation = reject; });
      const reconcile = vi.spyOn(agent, 'reconcileRfc64CatalogResponsibilityV1').mockImplementation(async id => {
        if (id === 'recovery-a') await preparation;
      });
      vi.spyOn(agent, 'resolveContextGraphSubscriptionBootstrapAuthority').mockImplementation(async id => ({
        outcome: 'allowed', source: 'registered-chain', reason: 'open-context-graph', metadataBootstrap: 'eligible', onChainId: id === 'recovery-a' ? 8n : BigInt(rows.get(id)!.onChainId!),
      }));
      await agent.start();
      await host.contextGraphSubscriptionAuthorityRecoveryRuntime?.close();
      await host.contextGraphSubscriptionRehydrationPromotionRuntime?.close();
      exposeRows = true;
      host.contextGraphSubscriptionRehydrationStatus = {
        rehydrationEnabled: true, activationCap: 1, persistedTotal: 4, systemExcluded: 0,
        hostedActivated: 0, hostedActivatedIds: [], activated: 0, capDisabled: false, completedAt: Date.now(), updatedAt: Date.now(),
      };
      host.contextGraphSubscriptionRehydrationAccountedIds.add('recovery-a');
      host.contextGraphSubscriptionRehydrationAccountedIds.add('pending-b');
      host.contextGraphSubscriptionRehydrationPendingIds.add('pending-b');
      host.contextGraphSubscriptionDormancyById.set('recovery-a', 'authorityUnavailable');
      host.contextGraphSubscriptionDormancyById.set('pending-b', 'activationCap');
      for (const id of ['pending-c', 'pending-d']) {
        host.contextGraphSubscriptionRehydrationAccountedIds.add(id);
        host.contextGraphSubscriptionRehydrationPendingIds.add(id);
        host.contextGraphSubscriptionDormancyById.set(id, 'activationCap');
      }
      const rollingPass = vi.fn(async (signal: AbortSignal) => agent.promoteDormantContextGraphSubscriptions(signal));
      const rolling = createRollingSubscriptionPromotionRuntime({ runPass: rollingPass, onError: error => { throw error; } });
      const recovery = new CoalescingRecurringTask({
        retryIntervalMs: 30_000, requestWhileRunning: 'drop',
        runPass: async signal => { await agent.retryUnavailableContextGraphSubscriptionAuthorities(signal); return 'rearm'; },
        onError: error => { throw error; }, closingMessage: 'Authority recovery closing',
      });
      host.contextGraphSubscriptionRehydrationPromotionRuntime = rolling;
      host.contextGraphSubscriptionAuthorityRecoveryRuntime = recovery;
      vi.useFakeTimers();
      try {
        recovery.request();
        rolling.schedule(30_000);
        await vi.advanceTimersByTimeAsync(0);
        expect(reconcile).toHaveBeenCalledWith('recovery-a');
        expect(host.contextGraphSubscriptionRehydrationSlotIds.has('recovery-a')).toBe(true);
        await vi.advanceTimersByTimeAsync(35_000);
        await rolling.whenIdle();
        expect(rollingPass).toHaveBeenCalledTimes(1);
        expect(rolling.scheduled).toBe(false);
        expect(host.subscribedContextGraphs.has('pending-b')).toBe(false);
        rejectPreparation(new Error('authority recovery preparation failed'));
        await recovery.whenIdle();
        await vi.advanceTimersByTimeAsync(0);
        await rolling.whenIdle();
        expect(host.subscribedContextGraphs.get('pending-b')?.subscribed).toBe(true);
        expect(host.contextGraphSubscriptionRehydrationPendingIds.has('pending-b')).toBe(false);
        expect(host.contextGraphSubscriptionRehydrationSlotIds.has('pending-b')).toBe(true);
        expect(host.subscribedContextGraphs.has('recovery-a')).toBe(false);
        expect(host.contextGraphSubscriptionDormancyById.get('recovery-a')).toBe('authorityUnavailable');
        expect(reconcile).toHaveBeenCalledWith('pending-b');
        rows.delete('pending-b');
        agent.deleteContextGraphSubscription('pending-b');
        agent.recordContextGraphSubscriptionClear(['pending-b']);
        await vi.advanceTimersByTimeAsync(0);
        await rolling.whenIdle();
        expect(host.subscribedContextGraphs.get('pending-c')?.subscribed).toBe(true);
        expect(rollingPass).toHaveBeenCalledTimes(3);
        agent.recordContextGraphSubscriptionClear(['pending-b']);
        await vi.advanceTimersByTimeAsync(0);
        await rolling.whenIdle();
        expect(rollingPass).toHaveBeenCalledTimes(3);
        agent.unsubscribeFromContextGraph('pending-c', { persist: false });
        agent.recordContextGraphSubscriptionClear([], ['pending-c']);
        await vi.advanceTimersByTimeAsync(0);
        await rolling.whenIdle();
        expect(host.subscribedContextGraphs.get('pending-d')?.subscribed).toBe(true);
        expect(rollingPass).toHaveBeenCalledTimes(4);
      } finally {
        rejectPreparation(new Error('cleanup'));
        await recovery.close();
        await rolling.close();
        vi.useRealTimers();
        await agent.stop();
        vi.restoreAllMocks();
      }
    });

    it('reconciles rolling promotion races and retry outcomes', async () => {
      const inactive = {
        ...createPromotionHarness([]).agent,
        store: undefined, getStatus: () => null, isCurrent: () => false,
        config: { contextGraphSubscriptionStore: undefined },
        contextGraphSubscriptionRehydrationStatus: null,
        contextGraphSubscriptionRehydrationPromotionRuntime: undefined,
        started: false,
      };
      await expect(
        promoteDormantContextGraphSubscriptions(
          inactive,
          new AbortController().signal,
        ),
      ).resolves.toBe('idle');

      const missing = createPromotionHarness([{ id: 'missing' }], {
        load: async () => null,
      });
      await expect(
        promoteDormantContextGraphSubscriptions(
          missing.agent,
          new AbortController().signal,
        ),
      ).resolves.toBe('idle');
      expect(missing.agent.contextGraphSubscriptionRehydrationPendingIds.size).toBe(0);
      expect(missing.agent.recordContextGraphSubscriptionClear)
        .toHaveBeenCalledWith(['missing']);

      const revoked = createPromotionHarness([{ id: 'revoked', subscribed: false, coreHosted: false }]);
      await promoteDormantContextGraphSubscriptions(
        revoked.agent,
        new AbortController().signal,
      );
      expect(revoked.agent.recordContextGraphSubscriptionClear)
        .toHaveBeenCalledWith([], ['revoked']);

      const alreadyActive = createPromotionHarness([{ id: 'already-active', subscribed: true }]);
      alreadyActive.agent.subscribedContextGraphs.set('already-active', promotionSubscription({ subscribed: true }));
      await promoteDormantContextGraphSubscriptions(
        alreadyActive.agent,
        new AbortController().signal,
      );
      expect(alreadyActive.agent.activatePersistedContextGraphSubscriptionRecord).not.toHaveBeenCalled();
      expect(alreadyActive.agent.contextGraphSubscriptionRehydrationPendingIds.size).toBe(0);

      for (const authority of ['denied', 'unavailable'] as const) {
        const blocked = createPromotionHarness([{ id: `blocked-${authority}`, subscribed: true }], { authority });
        await promoteDormantContextGraphSubscriptions(
          blocked.agent,
          new AbortController().signal,
        );
        expect(blocked.agent.log.warn).toHaveBeenCalled();
        expect(blocked.agent.contextGraphSubscriptionDormancyById.get(`blocked-${authority}`))
          .toBe(authority === 'denied' ? 'authorityDenied' : 'authorityUnavailable');
      }

      let reread = 0;
      const stale = createPromotionHarness([{ id: 'stale' }], {
        load: async () => (++reread === 1 ? { id: 'stale', subscribed: true } : null),
      });
      await promoteDormantContextGraphSubscriptions(
        stale.agent,
        new AbortController().signal,
      );
      expect(stale.agent.recordContextGraphSubscriptionClear)
        .toHaveBeenCalledWith(['stale']);

      let currentBinding = {
        id: 'binding-race',
        subscribed: true,
        onChainId: '7',
        onChainHash: `0x${'aa'.repeat(32)}`,
      };
      const laterEligible = {
        id: 'later-eligible',
        subscribed: true,
        onChainId: '8',
      };
      let enterAuthority!: () => void;
      let releaseAuthority!: () => void;
      const authorityEntered = new Promise<void>((resolve) => { enterAuthority = resolve; });
      const authorityGate = new Promise<void>((resolve) => { releaseAuthority = resolve; });
      const bindingRace = createPromotionHarness([currentBinding, laterEligible], {
        load: async (id) => ({ ...(id === currentBinding.id ? currentBinding : laterEligible) }),
      });
      bindingRace.agent.resolveContextGraphSubscriptionBootstrapAuthority
        .mockImplementation(async (id: string) => {
          if (id === currentBinding.id) {
            enterAuthority();
            await authorityGate;
          }
          return {
            outcome: 'allowed',
            source: 'registered-chain',
            reason: 'open-context-graph',
            metadataBootstrap: 'eligible',
            onChainId: 7n,
          } as const;
        });
      const racedPromotion = promoteDormantContextGraphSubscriptions(
          bindingRace.agent,
          new AbortController().signal,
        );
      await authorityEntered;
      currentBinding = {
        ...currentBinding,
        onChainHash: `0x${'bb'.repeat(32)}`,
      };
      releaseAuthority();
      await expect(racedPromotion).resolves.toBe('rearm');
      expect(bindingRace.agent.activatePersistedContextGraphSubscriptionRecord)
        .toHaveBeenCalledOnce();
      expect(bindingRace.agent.activatePersistedContextGraphSubscriptionRecord)
        .toHaveBeenCalledWith(expect.objectContaining(laterEligible), expect.any(Object));
      expect(bindingRace.agent.contextGraphSubscriptionRehydrationPendingIds)
        .toContain('binding-race');

      const activationFailure = createPromotionHarness([{ id: 'activation-failure', subscribed: true }], {
        activate: async () => { throw new Error('activation failed'); },
      });
      await expect(
        promoteDormantContextGraphSubscriptions(
          activationFailure.agent,
          new AbortController().signal,
        ),
      ).resolves.toBe('rearm');
      expect(activationFailure.agent.log.warn).toHaveBeenCalled();

      const batch = createPromotionHarness(
        Array.from({ length: 8 }, (_, i) => ({ id: `batch-${i}`, subscribed: true })),
        { cap: 9 },
      );
      await expect(
        promoteDormantContextGraphSubscriptions(
          batch.agent,
          new AbortController().signal,
        ),
      ).resolves.toBe('idle');
      expect(batch.agent.activatePersistedContextGraphSubscriptionRecord).toHaveBeenCalledTimes(8);
      expect(batch.agent.contextGraphSubscriptionRehydrationPendingIds.size).toBe(0);
    });

    it('fences capped promotion after authority and across strict binding repair', async () => {
      const reclassified = createPromotionHarness([
        { id: 'reclassified-after-authority', subscribed: true, onChainId: '7' },
      ]);
      reclassified.agent.resolveContextGraphSubscriptionBootstrapAuthority
        .mockImplementation(async (contextGraphId: string) => {
          reclassified.agent.contextGraphSubscriptionDormancyById
            .set(contextGraphId, 'authorityUnavailable');
          return {
            outcome: 'allowed',
            source: 'registered-chain',
            reason: 'open-context-graph',
            metadataBootstrap: 'eligible',
            onChainId: 7n,
          };
        });
      await expect(
        promoteDormantContextGraphSubscriptions(
          reclassified.agent,
          new AbortController().signal,
        ),
      ).resolves.toBe('rearm');
      expect(reclassified.agent.activatePersistedContextGraphSubscriptionRecord)
        .not.toHaveBeenCalled();

      const concurrentlyActive = createPromotionHarness([
        { id: 'active-after-authority', subscribed: true, onChainId: '7' },
      ]);
      concurrentlyActive.agent.resolveContextGraphSubscriptionBootstrapAuthority
        .mockImplementation(async (contextGraphId: string) => {
          concurrentlyActive.agent.subscribedContextGraphs.set(contextGraphId, promotionSubscription({ subscribed: true }));
          return {
            outcome: 'allowed',
            source: 'registered-chain',
            reason: 'open-context-graph',
            metadataBootstrap: 'eligible',
            onChainId: 7n,
          };
        });
      await expect(
        promoteDormantContextGraphSubscriptions(
          concurrentlyActive.agent,
          new AbortController().signal,
        ),
      ).resolves.toBe('idle');
      expect(concurrentlyActive.agent.activatePersistedContextGraphSubscriptionRecord)
        .not.toHaveBeenCalled();
      expect(concurrentlyActive.agent.contextGraphSubscriptionRehydrationPendingIds.size)
        .toBe(0);
      expect(concurrentlyActive.agent.contextGraphSubscriptionDormancyById.size).toBe(0);

      const staleBeforePrepare = createPromotionHarness([
        { id: 'stale-before-prepare', subscribed: true, onChainId: '7' },
      ]);
      staleBeforePrepare.agent.activatePersistedContextGraphSubscriptionRecord
        .mockImplementation(async (row: any, options: any) => {
          const subscription = promotionSubscription({ subscribed: true, onChainId: row.onChainId });
          staleBeforePrepare.agent.subscribedContextGraphs.set(row.id, subscription);
          staleBeforePrepare.agent.contextGraphSubscriptionDormancyById
            .set(row.id, 'authorityUnavailable');
          await options.prepare(subscription, vi.fn());
          return subscription;
        });
      await expect(
        promoteDormantContextGraphSubscriptions(
          staleBeforePrepare.agent,
          new AbortController().signal,
        ),
      ).resolves.toBe('rearm');
      expect(staleBeforePrepare.agent.log.warn).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('became stale'),
      );

      const staleDuringRepair = createPromotionHarness([
        { id: 'stale-during-repair', subscribed: true, onChainId: '042' },
      ]);
      staleDuringRepair.agent.resolveContextGraphSubscriptionBootstrapAuthority
        .mockResolvedValue({
          outcome: 'allowed',
          source: 'registered-chain',
          reason: 'open-context-graph',
          metadataBootstrap: 'eligible',
          onChainId: 8n,
        });
      const staleDuringRepairNetworkEffects = vi.fn();
      staleDuringRepair.agent.persistContextGraphSubscriptionStrict
        .mockImplementation(async (contextGraphId: string) => {
          await Promise.resolve();
          staleDuringRepair.agent.contextGraphSubscriptionPersistRevisions
            .set(contextGraphId, 1);
        });
      staleDuringRepair.agent.activatePersistedContextGraphSubscriptionRecord
        .mockImplementation(async (row: any, options: any) => {
          const subscription = promotionSubscription({ subscribed: true, onChainId: options.onChainId });
          staleDuringRepair.agent.subscribedContextGraphs.set(row.id, subscription);
          await options.prepare(subscription, (isCurrent: () => boolean) =>
            staleDuringRepair.agent.persistContextGraphSubscriptionStrict(row.id, subscription, row.syncScoped, isCurrent));
          if (!options.isCurrent(subscription)) throw new Error('stale activation');
          staleDuringRepairNetworkEffects();
          return subscription;
        });
      await expect(
        promoteDormantContextGraphSubscriptions(
          staleDuringRepair.agent,
          new AbortController().signal,
        ),
      ).resolves.toBe('rearm');
      expect(staleDuringRepair.agent.persistContextGraphSubscriptionStrict)
        .toHaveBeenCalledOnce();
      expect(staleDuringRepair.agent.reconcileRfc64CatalogResponsibilityV1)
        .not.toHaveBeenCalled();
      expect(staleDuringRepairNetworkEffects).not.toHaveBeenCalled();
      expect(staleDuringRepair.agent.contextGraphSubscriptionRehydrationPendingIds)
        .toContain('stale-during-repair');
      expect(staleDuringRepair.agent.log.warn).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('became stale'),
      );
    });

    it('keeps rehydration diagnostics when a persisted subscription delete fails', async () => {
      const rows = Array.from({ length: 65 }, (_, i) => ({
        id: `failed-delete-cg-${String(i).padStart(3, '0')}`,
        name: `Failed Delete CG ${i}`,
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
        syncScoped: true,
      }));
      const subscriptionStore = {
        loadAll: async () => rows,
        save: async () => {},
        delete: async () => {
          throw new Error('delete failed');
        },
      };
      const agent = await DKGAgent.create({
        name: 'CapRehydrationDeleteFailure',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
      });
      try {
        await agent.start();
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          activated: 64,
          dormant: 1,
        });
        agent.unsubscribeFromContextGraph('failed-delete-cg-000');
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          activated: 64,
          dormant: 1,
        });
      } finally {
        await agent.stop().catch(() => {});
      }
    });

    it('keeps a persistence acknowledgement dormant until explicit subscription replaces its intent', async () => {
      const rows = Array.from({ length: 66 }, (_, i) => ({
        id: `one-write-cg-${String(i).padStart(3, '0')}`,
        name: `One Write CG ${i}`,
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
        syncScoped: true,
      }));
      const saved: any[] = [];
      const subscriptionStore = {
        loadAll: async () => rows,
        save: async (record: any) => {
          saved.push(record);
        },
        delete: async () => {},
      };
      const agent = await DKGAgent.create({
        name: 'CapRehydrationOneWrite',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
      });
      try {
        await agent.start();
        const beforeStatus = agent.getContextGraphSubscriptionRehydrationStatus();
        expect(beforeStatus).toMatchObject({
          activated: 64,
          dormant: 2,
          dormantIds: ['one-write-cg-064', 'one-write-cg-065'],
        });

        agent.setContextGraphSubscription('one-write-cg-064', {
          name: 'One Write CG 64',
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(saved.map((r) => r.id)).toContain('one-write-cg-064');
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          activated: 64, dormant: 2, dormantIds: ['one-write-cg-064', 'one-write-cg-065'],
        });
        agent.subscribeToContextGraph('one-write-cg-064');
        const afterStatus = agent.getContextGraphSubscriptionRehydrationStatus();
        expect(afterStatus).toMatchObject({
          persistedTotal: 66,
          activated: 65,
          dormant: 1,
          dormantIds: ['one-write-cg-065'],
        });
        expect(afterStatus?.completedAt).toBe(beforeStatus?.completedAt);
        expect(afterStatus?.updatedAt).toBeGreaterThanOrEqual(beforeStatus?.updatedAt ?? 0);
      } finally {
        await agent.stop().catch(() => {});
      }
    });

    it('serializes a queued delete after an earlier same-context save', async () => {
      const rows = Array.from({ length: 65 }, (_, i) => ({
        id: `stale-write-cg-${String(i).padStart(3, '0')}`,
        name: `Stale Write CG ${i}`,
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
        syncScoped: true,
      }));
      const saveResolvers: Array<() => void> = [];
      const subscriptionStore = {
        loadAll: async () => rows,
        save: async () => new Promise<void>((resolve) => {
          saveResolvers.push(resolve);
        }),
        delete: async () => {},
      };
      const agent = await DKGAgent.create({
        name: 'CapRehydrationStaleWrite',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
      });
      try {
        await agent.start();
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 65,
          activated: 64,
          dormant: 1,
          dormantIds: ['stale-write-cg-064'],
        });
        const startupSaveCount = saveResolvers.length;

        agent.setContextGraphSubscription('stale-write-cg-064', {
          name: 'Stale Write CG 64',
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
        });
        agent.setContextGraphSubscription('stale-write-cg-064', {
          name: 'Stale Write CG 64',
          subscribed: false,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));

        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 65,
          activated: 64,
          dormant: 1,
          dormantIds: ['stale-write-cg-064'],
        });
        expect(saveResolvers).toHaveLength(startupSaveCount + 1);
        saveResolvers[startupSaveCount]();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 64,
          activated: 64,
          dormant: 0,
          dormantIds: [],
        });
      } finally {
        for (const resolve of saveResolvers) resolve();
        await agent.stop().catch(() => {});
      }
    });

    it('serializes same-context persisted writes so the newest saved state wins', async () => {
      const rows = Array.from({ length: 64 }, (_, i) => ({
        id: `new-race-cg-${String(i).padStart(3, '0')}`,
        name: `New Race CG ${i}`,
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
        syncScoped: true,
      }));
      const persisted = new Map<string, any>(rows.map((r) => [r.id, { ...r }]));
      const saveResolvers: Array<{ id: string; resolve: () => void }> = [];
      const subscriptionStore = {
        loadAll: async () => [...persisted.values()],
        save: async (record: any) => new Promise<void>((resolve) => {
          saveResolvers.push({
            id: record.id,
            resolve: () => {
              persisted.set(record.id, { ...record });
              resolve();
            },
          });
        }),
        delete: async () => {},
      };
      const agent = await DKGAgent.create({
        name: 'CapRehydrationNewRace',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
      });
      try {
        await agent.start();
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 64,
          activated: 64,
          dormant: 0,
          dormantIds: [],
        });
        const startupSaveCount = saveResolvers.length;

        agent.setContextGraphSubscription('new-race-created', {
          name: 'New Race Created',
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
        });
        agent.setContextGraphSubscription('new-race-created', {
          name: 'New Race Created',
          subscribed: true,
          synced: true,
          sharedMemorySynced: false,
          metaSynced: false,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(saveResolvers.slice(startupSaveCount).map((entry) => entry.id)).toEqual([
          'new-race-created',
        ]);

        saveResolvers[startupSaveCount].resolve();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(saveResolvers.slice(startupSaveCount).map((entry) => entry.id)).toEqual([
          'new-race-created',
          'new-race-created',
        ]);
        saveResolvers[startupSaveCount + 1].resolve();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 65,
          activated: 65,
          dormant: 0,
          dormantIds: [],
        });
        expect(persisted.get('new-race-created')?.synced).toBe(true);
      } finally {
        for (const { resolve } of saveResolvers) resolve();
        await agent.stop().catch(() => {});
      }
    });

    it('keeps an older successful persistence when a queued newer write fails', async () => {
      const rows = Array.from({ length: 64 }, (_, i) => ({
        id: `fail-race-cg-${String(i).padStart(3, '0')}`,
        name: `Fail Race CG ${i}`,
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
        syncScoped: true,
      }));
      const persisted = new Map<string, any>(rows.map((r) => [r.id, { ...r }]));
      const saveResolvers: Array<{ id: string; resolve: () => void; reject: () => void }> = [];
      const subscriptionStore = {
        loadAll: async () => [...persisted.values()],
        save: async (record: any) => new Promise<void>((resolve, reject) => {
          saveResolvers.push({
            id: record.id,
            resolve: () => {
              persisted.set(record.id, { ...record });
              resolve();
            },
            reject: () => reject(new Error('save failed')),
          });
        }),
        delete: async () => {},
      };
      const agent = await DKGAgent.create({
        name: 'CapRehydrationFailedLatestRace',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
      });
      try {
        await agent.start();
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 64,
          activated: 64,
          dormant: 0,
          dormantIds: [],
        });
        const startupSaveCount = saveResolvers.length;

        agent.setContextGraphSubscription('fail-race-created', {
          name: 'Fail Race Created',
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
        });
        agent.setContextGraphSubscription('fail-race-created', {
          name: 'Fail Race Created',
          subscribed: true,
          synced: true,
          sharedMemorySynced: false,
          metaSynced: false,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(saveResolvers.slice(startupSaveCount).map((entry) => entry.id)).toEqual([
          'fail-race-created',
        ]);

        saveResolvers[startupSaveCount].resolve();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 65,
          activated: 65,
          dormant: 0,
          dormantIds: [],
        });
        expect(saveResolvers.slice(startupSaveCount).map((entry) => entry.id)).toEqual([
          'fail-race-created',
          'fail-race-created',
        ]);

        saveResolvers[startupSaveCount + 1].reject();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 65,
          activated: 65,
          dormant: 0,
          dormantIds: [],
        });
        expect(persisted.get('fail-race-created')?.synced).toBe(false);
      } finally {
        for (const { resolve } of saveResolvers) resolve();
        await agent.stop().catch(() => {});
      }
    });

    it('disables the rehydration activation cap when configured with zero', async () => {
      const rows = Array.from({ length: 70 }, (_, i) => ({
        id: `uncapped-cg-${String(i).padStart(3, '0')}`,
        name: `Uncapped CG ${i}`,
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
        syncScoped: true,
      }));
      const subscriptionStore = {
        loadAll: async () => rows,
        save: async () => {},
        delete: async () => {},
      };
      const agent = await DKGAgent.create({
        name: 'CapRehydrationDisabled',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
        maxRehydratedContextGraphSubscriptions: 0,
      });
      try {
        await agent.start();
        const subs = agent.getSubscribedContextGraphs();
        expect(rows.filter((r) => subs.get(r.id)?.subscribed === true)).toHaveLength(rows.length);
        expect(((agent as any).config.syncContextGraphs ?? []).filter(
          (id: string) => id.startsWith('uncapped-cg-'),
        )).toHaveLength(rows.length);
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 70,
          activated: 70,
          dormant: 0,
          activationCap: 0,
          capDisabled: true,
          hostedActivatedIds: [],
          dormantIds: [],
        });
      } finally {
        await agent.stop().catch(() => {});
      }
    });

    it('rebuilds persisted onChainHash reverse lookup during rehydration', async () => {
      const wireId = `0x${'a'.repeat(64)}`;
      const subscriptionStore = {
        loadAll: async () => [{
          id: 'wire-restore-cg',
          name: 'Wire Restore',
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
          onChainHash: wireId.toUpperCase(),
          syncScoped: true,
        }],
        save: async () => {},
        delete: async () => {},
      };
      const agent = await DKGAgent.create({
        name: 'WireIdRehydration',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
      });
      try {
        await agent.start();
        expect(agent.getSubscribedContextGraphs().get('wire-restore-cg')?.onChainHash).toBe(wireId);
        expect((agent as any).wireIdToLocalCgId.get(wireId)).toBe('wire-restore-cg');
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('exempts coreHosted graphs from the rehydration cap so hosted graphs always restore (#997)', async () => {
      const cap = 2;
      const mkRow = (id: string, coreHosted: boolean) => ({
        id, name: id, subscribed: true, synced: false,
        sharedMemorySynced: false, metaSynced: false, syncScoped: true, coreHosted,
      });
      const hosted = Array.from({ length: 3 }, (_, i) => mkRow(`hosted-cg-${i}`, true));
      const user = Array.from({ length: 5 }, (_, i) => mkRow(`user-cg-${i}`, false));
      const rows = [...hosted, ...user];
      const subscriptionStore = {
        loadAll: async () => rows,
        save: async () => {},
        delete: async () => {},
      };
      const agent = await DKGAgent.create({
        name: 'CapHostedExempt',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
        maxRehydratedContextGraphSubscriptions: cap,
      });
      try {
        await agent.start();
        const subs = agent.getSubscribedContextGraphs();
        // ALL coreHosted graphs activate (exempt from the cap — host-mode /
        // chain-reconcile depends on it); the non-hosted backlog stays capped.
        const hostedActive = hosted.filter((r) => subs.get(r.id)?.subscribed === true).length;
        const userActive = user.filter((r) => subs.get(r.id)?.subscribed === true).length;
        expect(hostedActive).toBe(hosted.length); // all 3 hosted restored despite cap=2
        expect(userActive).toBe(cap);              // user backlog capped at 2
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: rows.length,
          hostedActivated: hosted.length,
          hostedActivatedIds: hosted.map((r) => r.id),
          activated: hosted.length + cap,
          dormant: user.length - cap,
          activationCap: cap,
        });
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('clearContextGraphSubscriptions clears USER subscriptions but PRESERVES the system context graphs (#997)', async () => {
      const persisted = new Map<string, any>();
      for (let i = 0; i < 5; i++) {
        persisted.set(`clear-cg-${i}`, {
          id: `clear-cg-${i}`,
          name: `Clear ${i}`,
          subscribed: true,
          synced: false,
          syncScoped: true,
        });
      }
      // A coreHosted graph: a LEGITIMATE hosted graph, not part of the stale
      // backlog — the clear must preserve it (host-mode/reconcile depends on it),
      // exactly like the rehydration cap exempts it.
      persisted.set('hosted-cg', {
        id: 'hosted-cg',
        name: 'Hosted',
        subscribed: true,
        synced: false,
        syncScoped: true,
        coreHosted: true,
      });
      const subscriptionStore = {
        loadAll: async () => [...persisted.values()],
        save: async (r: any) => { persisted.set(r.id, { ...r }); },
        delete: async (id: string) => {
          if (!persisted.has(id)) throw new Error(`missing ${id}`);
          persisted.delete(id);
        },
      };
      const agent = await DKGAgent.create({
        name: 'ClearSubscriptions',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
      });
      const systemIds = Object.values(SYSTEM_CONTEXT_GRAPHS) as string[];
      try {
        await agent.start();
        // start() rehydrates our 5 user CGs AND subscribes+persists the system CGs
        // (agents/ontology — the network control plane).
        expect([...persisted.keys()].filter((k) => k.startsWith('clear-cg-'))).toHaveLength(5);
        expect(agent.getSubscribedContextGraphs().get('clear-cg-0')?.subscribed).toBe(true);
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 6,
          systemExcluded: 0,
          hostedActivated: 1,
          hostedActivatedIds: ['hosted-cg'],
          activated: 6,
          dormant: 0,
          dormantIds: [],
        });
        for (const sys of systemIds) {
          expect(agent.getSubscribedContextGraphs().get(sys)?.subscribed).toBe(true);
        }

        const cleared = await agent.clearContextGraphSubscriptions();

        // Exactly the 5 USER subscriptions are cleared — system CGs are never counted.
        expect(cleared).toBe(5);
        // No user row survives, live or persisted.
        expect([...persisted.keys()].some((k) => k.startsWith('clear-cg-'))).toBe(false);
        const userStillActive = ['clear-cg-0', 'clear-cg-1', 'clear-cg-2', 'clear-cg-3', 'clear-cg-4'].filter(
          (id) => agent.getSubscribedContextGraphs().get(id)?.subscribed === true,
        );
        expect(userStillActive).toHaveLength(0);

        // System context graphs are PRESERVED — live subscription intact AND the
        // persisted row kept — so the node never loses control-plane gossip.
        for (const sys of systemIds) {
          expect(agent.getSubscribedContextGraphs().get(sys)?.subscribed).toBe(true);
          expect(persisted.has(sys)).toBe(true);
        }

        // The coreHosted graph is PRESERVED too — NOT counted in `cleared`, still
        // subscribed, and its persisted row kept (the clear exempts hosted graphs
        // just like the rehydration cap, so host-mode/reconcile is never dropped).
        expect(agent.getSubscribedContextGraphs().get('hosted-cg')?.subscribed).toBe(true);
        expect(persisted.has('hosted-cg')).toBe(true);
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 1,
          systemExcluded: 0,
          hostedActivated: 1,
          hostedActivatedIds: ['hosted-cg'],
          activated: 1,
          dormant: 0,
          dormantIds: [],
        });
        for (const mapName of [
          'contextGraphSubscriptionPersistRevisions',
          'contextGraphSubscriptionPersistAppliedRevisions',
          'contextGraphSubscriptionPersistCanceledRevisions',
          'contextGraphSubscriptionPersistPendingRevisions',
        ]) {
          expect((agent as any)[mapName].has('clear-cg-0')).toBe(false);
        }
        expect((agent as any).contextGraphSubscriptionPersistence.hasLane('clear-cg-0')).toBe(false);
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('invalidates pending persisted callbacks before clearing subscriptions', async () => {
      const rows = Array.from({ length: 64 }, (_, i) => ({
        id: `preclear-cg-${String(i).padStart(3, '0')}`,
        name: `Preclear CG ${i}`,
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
        syncScoped: true,
      }));
      const persisted = new Map<string, any>(rows.map((r) => [r.id, { ...r }]));
      const saveResolvers: Array<{ id: string; resolve: () => void }> = [];
      const subscriptionStore = {
        loadAll: async () => [...persisted.values()],
        save: async (record: any) => new Promise<void>((resolve) => {
          saveResolvers.push({
            id: record.id,
            resolve: () => {
              persisted.set(record.id, { ...record });
              resolve();
            },
          });
        }),
        delete: async (id: string) => {
          if (!persisted.has(id)) throw new Error(`missing ${id}`);
          persisted.delete(id);
        },
      };
      const agent = await DKGAgent.create({
        name: 'ClearSubscriptionsPendingSave',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
      });
      try {
        await agent.start();
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 64,
          activated: 64,
          dormant: 0,
          dormantIds: [],
        });
        const startupSaveCount = saveResolvers.length;

        agent.setContextGraphSubscription('preclear-created', {
          name: 'Preclear Created',
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(saveResolvers.slice(startupSaveCount).map((entry) => entry.id)).toEqual([
          'preclear-created',
        ]);

        let clearSettled = false;
        const clearPromise = agent.clearContextGraphSubscriptions().then((cleared) => {
          clearSettled = true;
          return cleared;
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(clearSettled).toBe(false);

        saveResolvers.find((entry) => entry.id === 'preclear-created')?.resolve();
        expect(await clearPromise).toBe(65);
        expect(agent.getSubscribedContextGraphs().get('preclear-created')).toBeUndefined();
        expect(persisted.has('preclear-created')).toBe(false);
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 0,
          activated: 0,
          dormant: 0,
          dormantIds: [],
        });
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 0,
          activated: 0,
          dormant: 0,
          dormantIds: [],
        });
        for (const mapName of [
          'contextGraphSubscriptionPersistRevisions',
          'contextGraphSubscriptionPersistAppliedRevisions',
          'contextGraphSubscriptionPersistCanceledRevisions',
          'contextGraphSubscriptionPersistPendingRevisions',
        ]) {
          expect((agent as any)[mapName].has('preclear-created')).toBe(false);
        }
        expect((agent as any).contextGraphSubscriptionPersistence.hasLane('preclear-created')).toBe(false);
      } finally {
        for (const { resolve } of saveResolvers) resolve();
        await agent.stop().catch(() => {});
      }
    });

    it('does not allocate subscription persist revision state without a subscription store', async () => {
      const agent = await DKGAgent.create({
        name: 'StorelessSubscriptionRevisionCleanup',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
      });
      try {
        await agent.start();
        agent.setContextGraphSubscription('storeless-transient', {
          name: 'Storeless Transient',
          subscribed: true,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
        });
        agent.persistContextGraphSubscriptionState('storeless-transient');
        agent.setContextGraphSubscription('storeless-transient', {
          name: 'Storeless Transient',
          subscribed: false,
          synced: false,
          sharedMemorySynced: false,
          metaSynced: false,
        });
        expect(await agent.clearContextGraphSubscriptions()).toBe(0);

        for (const mapName of [
          'contextGraphSubscriptionPersistRevisions',
          'contextGraphSubscriptionPersistAppliedRevisions',
          'contextGraphSubscriptionPersistCanceledRevisions',
          'contextGraphSubscriptionPersistPendingRevisions',
        ]) {
          expect((agent as any)[mapName].has('storeless-transient')).toBe(false);
        }
        expect((agent as any).contextGraphSubscriptionPersistence.hasLane('storeless-transient')).toBe(false);
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('downgrades failed active deletes to dormant rehydration diagnostics during clear', async () => {
      const failedId = 'clear-fail-cg-0';
      const successId = 'clear-fail-cg-1';
      const persisted = new Map<string, any>([failedId, successId].map((id) => [id, {
        id,
        name: id,
        subscribed: true,
        synced: false,
        sharedMemorySynced: false,
        metaSynced: false,
        syncScoped: true,
      }]));
      const subscriptionStore = {
        loadAll: async () => [...persisted.values()],
        save: async (record: any) => { persisted.set(record.id, { ...record }); },
        delete: async (id: string) => {
          if (id === failedId) throw new Error('delete failed');
          if (!persisted.has(id)) throw new Error(`missing ${id}`);
          persisted.delete(id);
        },
      };
      const agent = await DKGAgent.create({
        name: 'ClearSubscriptionsPartialFailure',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphSubscriptionStore: subscriptionStore,
      });
      try {
        await agent.start();
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 2,
          activated: 2,
          dormant: 0,
          dormantIds: [],
        });

        expect(await agent.clearContextGraphSubscriptions()).toBe(1);
        expect(agent.getSubscribedContextGraphs().get(failedId)).toBeUndefined();
        expect(agent.getSubscribedContextGraphs().get(successId)).toBeUndefined();
        expect(persisted.has(failedId)).toBe(true);
        expect(persisted.has(successId)).toBe(false);
        expect(agent.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
          persistedTotal: 1,
          activated: 0,
          dormant: 1,
          dormantIds: [failedId],
          dormantReasons: {
            activationCap: [],
            authorityDenied: [],
            authorityUnavailable: [],
            rehydrationDisabled: [],
            deactivated: [failedId],
          },
        });
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('canonicalizes Ethereum agent membership principals before persistence', async () => {
      const persistedMembers = new Map<string, any>();
      const deletedMembers: string[] = [];
      const membershipStore = {
        upsert: async (record: any) => {
          persistedMembers.set(`${record.contextGraphId}|${record.principalType}|${record.principalId}`, { ...record });
        },
        delete: async (contextGraphId: string, principalType: string, principalId: string) => {
          const key = `${contextGraphId}|${principalType}|${principalId}`;
          deletedMembers.push(key);
          persistedMembers.delete(key);
        },
      };
      const lowercaseAddress = '0x86b8521581b87e21ebd730cbba110e1480454d6d';
      const checksumAddress = ethers.getAddress(lowercaseAddress);

      const agent = await DKGAgent.create({
        name: 'MembershipPrincipalCanonical',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
        contextGraphMembershipStore: membershipStore,
      });

      try {
        await agent.start();
        await agent.createContextGraph({
          id: 'membership-canonical-cg',
          name: 'Membership Canonical',
          accessPolicy: 1,
          allowedAgents: [lowercaseAddress],
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(persistedMembers.get(`membership-canonical-cg|agent|${checksumAddress}`)).toMatchObject({
          contextGraphId: 'membership-canonical-cg',
          principalType: 'agent',
          principalId: checksumAddress,
          role: 'participant',
          status: 'active',
          source: 'allowed-agent',
        });
        expect(persistedMembers.has(`membership-canonical-cg|agent|${lowercaseAddress}`)).toBe(false);

        await agent.removeAgentFromContextGraph('membership-canonical-cg', lowercaseAddress);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(deletedMembers).toContain(`membership-canonical-cg|agent|${checksumAddress}`);
      } finally {
        await agent.stop().catch(() => {});
      }
    });


    it('syncContextGraphFromConnectedPeers returns empty stats without peers', async () => {
      const agent = await DKGAgent.create({
        name: 'RuntimeCatchupNoPeers',
        listenHost: '127.0.0.1',
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
      });

      try {
        await agent.start();
        agent.subscribeToContextGraph('runtime-contextGraph');
        const result = await agent.syncContextGraphFromConnectedPeers('runtime-contextGraph', {
          includeSharedMemory: true,
        });

        expect(result.connectedPeers).toBe(0);
        expect(result.syncCapablePeers).toBe(0);
        expect(result.peersTried).toBe(0);
        expect(result.dataSynced).toBe(0);
        expect(result.sharedMemorySynced).toBe(0);
        expect(result.diagnostics.noProtocolPeers).toBe(0);
        expect(result.diagnostics.durable.emptyResponses).toBe(0);
        expect(result.diagnostics.sharedMemory.emptyResponses).toBe(0);
      } finally {
        await agent.stop().catch(() => {});
      }
    });
});
