import { describe, it, expect, vi } from 'vitest';
import { resolvePublishedKnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';
import { GraphManager } from '@origintrail-official/dkg-storage';
import { createAgent, CG_ID, ENTITY_BASE, registerGraph, writeDraft } from './_helpers/memory-layers.js';

describe('rootless graph-scoped KA lifecycle', () => {
  it('rejects unsealed SWM recovery and preserves the complete WM draft', async () => {
    const agent = await createAgent('SealInSwmBot');
    await registerGraph(agent, 'Seal-in-SWM E2E');

    const name = 'seal-in-swm';
    await writeDraft(agent, name, [
      { subject: `${ENTITY_BASE}:sis`, predicate: 'http://schema.org/name', object: '"Seal In SWM"' },
    ]);

    await expect(
      agent.assertion.promote(CG_ID, name, { skipSeal: true }),
    ).rejects.toMatchObject({ code: 'UNSEALED_SHARE_BLOCKED' });
    await expect(
      agent.assertion.finalize(CG_ID, name, { layer: 'swm' }),
    ).rejects.toMatchObject({ code: 'LEGACY_KA_READ_ONLY' });

    const wm = await agent.assertion.query(CG_ID, name);
    expect(wm).toHaveLength(1);
    expect(wm[0]?.subject).toBe(`${ENTITY_BASE}:sis`);
  }, 30_000);

  it('strips the generated private-CG catalog floor on pre-registration product-path promote', async () => {
    const agent = await createAgent('PrivateCgCatalogPromoteBot');
    const cg = `${CG_ID}-private-local`;
    const callerAgentAddress = agent.defaultAgentAddress ?? agent.peerId;
    await agent.createContextGraph({
      id: cg,
      name: 'Private Local CG Catalog Promote E2E',
      accessPolicy: 1,
      callerAgentAddress,
    });
    expect(await agent.getContextGraphOnChainId(cg)).toBeNull();

    const name = 'private-local-catalog-promote';
    await agent.assertion.create(cg, name);
    await agent.assertion.write(cg, name, [
      { subject: `${ENTITY_BASE}:plcp`, predicate: 'http://schema.org/name', object: '"Private Local Catalog Promote"' },
    ]);
    await agent.assertion.finalize(cg, name);

    const publisherPromote = vi.spyOn(agent.publisher, 'assertionPromote');
    const promoted = await agent.assertion.promote(cg, name);
    expect(promoted.sealed).toBe(true);
    expect(promoted.publishReady).toBe(true);
    expect(publisherPromote).toHaveBeenCalledWith(
      cg,
      name,
      callerAgentAddress,
      expect.objectContaining({ accessPolicy: 'ownerOnly' }),
    );
    publisherPromote.mockRestore();

    const cgDid = `did:dkg:context-graph:${cg}`;
    const swmGraph = `${cgDid}/_shared_memory`;
    const swmMetaGraph = `${cgDid}/_shared_memory_meta`;
    const swmCatalog = await (agent as any).store.query(
      `SELECT ?p ?o WHERE { GRAPH <${swmGraph}> { <${cgDid}> ?p ?o } }`,
    );
    expect(swmCatalog.type).toBe('bindings');
    expect(swmCatalog.bindings).toHaveLength(0);

    const swmCatalogOwner = await (agent as any).store.query(
      `SELECT ?owner WHERE { GRAPH <${swmMetaGraph}> { <${cgDid}> <http://dkg.io/ontology/workspaceOwner> ?owner } }`,
    );
    expect(swmCatalogOwner.type).toBe('bindings');
    expect(swmCatalogOwner.bindings).toHaveLength(0);
  }, 30_000);

  it('preserves an explicit allow-list envelope through promote and durable workspace state', async () => {
    const agent = await createAgent('ExplicitAllowListPromoteBot');
    const cg = `${CG_ID}-explicit-allow-list`;
    await agent.createContextGraph({ id: cg, name: 'Explicit Allow List Promote E2E' });
    const name = 'explicit-allow-list-promote';
    await agent.assertion.create(cg, name);
    await agent.assertion.write(cg, name, [
      { subject: `${ENTITY_BASE}:ealp`, predicate: 'http://schema.org/name', object: '"Restricted"' },
    ]);
    await agent.assertion.finalize(cg, name);

    const allowedPeers = ['reader-peer-a', 'reader-peer-b'];
    const publisherPromote = vi.spyOn(agent.publisher, 'assertionPromote');
    await agent.assertion.promote(cg, name, {
      accessPolicy: 'allowList',
      allowedPeers,
    });
    expect(publisherPromote).toHaveBeenCalledWith(
      cg,
      name,
      agent.defaultAgentAddress ?? agent.peerId,
      expect.objectContaining({ accessPolicy: 'allowList', allowedPeers }),
    );

    const intent = await agent.resolveFinalizedAssertionVmPublishIntent(cg, name);
    const head = await resolvePublishedKnowledgeAssetWorkspaceHead({
      store: (agent as any).store,
      graphManager: new GraphManager((agent as any).store),
      contextGraphId: cg,
      kaUal: intent.kaUal,
    });
    expect(head?.access).toMatchObject({ kind: 'persisted', accessPolicy: 'allowList' });
    expect(head?.access.allowedPeers).toHaveLength(allowedPeers.length);
    expect(new Set(head?.access.allowedPeers)).toEqual(new Set(allowedPeers));
    publisherPromote.mockRestore();
  }, 30_000);

  // B3 (#1116 CORE REGRESSION GUARD): the seal is context-graph-INDEPENDENT, so
  // a default FULL share SEALS even when the CG was NEVER registered on-chain —
  // registration is deferred to publish time. This is the claim the existing
  // seal-decoupled tests do NOT cover (they register the CG first). A regression
  // that reintroduces seal-time CG registration FAILS the `getContextGraphOnChainId`
  // assertion below (the CG would already be on-chain after the share).
  it('seals a FULL share on an UNregistered CG (no seal-time registration); registers + publishes at publish time', async () => {
    const agent = await createAgent('UnregisteredCgSealBot');
    const unregisteredCgId = `${CG_ID}-full-share-deferred-registration`;
    // LOCAL-ONLY CG: created but DELIBERATELY never registered on-chain.
    await agent.createContextGraph({ id: unregisteredCgId, name: 'Unregistered CG Seal E2E' });

    // Keep the semantic boundary explicit: SWM may reserve a globally unique KA
    // number for eventual VM publication, but it must not discover, inspect, or
    // create a ContextGraphs record. This catches a regression where an
    // authority/signing helper quietly turns local-first SWM into a dependency
    // on the CG registry RPC (or spends gas by registering the graph).
    const chain = (agent as any).chain;
    const cgRegistrationWrite = vi.spyOn(chain, 'createContextGraph');
    const cgNameBindingRead = vi.spyOn(chain, 'resolveContextGraphIdByNameHash');
    const cgAccessPolicyRead = vi.spyOn(chain, 'getContextGraphAccessPolicy');
    // The folded authority read is the agent's default seam now and does not go
    // through the point reads above, so it needs its own guard.
    const cgLiveAuthorityRead = vi.spyOn(chain, 'getContextGraphLiveAuthority');
    const cgPublishPolicyRead = vi.spyOn(chain, 'getContextGraphPublishPolicy');
    const cgParticipantRosterRead = vi.spyOn(chain, 'getContextGraphParticipantAgents');
    const kaNumberFloorRead = vi.spyOn(chain, 'getMaxKaNumberForAuthor');

    const name = 'unregistered-cg-seal';
    await agent.assertion.create(unregisteredCgId, name);
    await agent.assertion.write(unregisteredCgId, name, [
      { subject: `${ENTITY_BASE}:ucs`, predicate: 'http://schema.org/name', object: '"Unregistered CG Seal"' },
    ]);

    // Default FULL share — must SEAL despite the CG being unregistered (the seal
    // no longer depends on CG registration).
    const fullShare = await agent.assertion.promote(unregisteredCgId, name);
    expect(fullShare.sealed).toBe(true);
    expect(fullShare.publishReady).toBe(true);
    expect(await agent.assertion.history(unregisteredCgId, name)).toMatchObject({
      state: 'promoted',
      status: 'swm-shared',
      swmCurrentAssertion: expect.any(String),
    });

    expect(cgRegistrationWrite).not.toHaveBeenCalled();
    expect(cgNameBindingRead).not.toHaveBeenCalled();
    expect(cgAccessPolicyRead).not.toHaveBeenCalled();
    expect(cgLiveAuthorityRead).not.toHaveBeenCalled();
    expect(cgPublishPolicyRead).not.toHaveBeenCalled();
    expect(cgParticipantRosterRead).not.toHaveBeenCalled();
    // Incidental identity allocation, not CG registration: one cold-author
    // high-water read keeps the reserved UAL collision-free across restarts.
    expect(kaNumberFloorRead).toHaveBeenCalledTimes(1);

    // CORE ASSERTION: the CG is STILL unregistered after sealing — sealing did
    // NOT register it on-chain. Reintroducing seal-time registration breaks here.
    const onChainIdAfterSeal = await agent.getContextGraphOnChainId(unregisteredCgId);
    expect(onChainIdAfterSeal == null).toBe(true);

    // And publishing the unregistered CG fails CLOSED for that exact reason —
    // proving the registration gap is real (not silently papered over at seal).
    // #1116 (round 5, FIX 3b): assert BOTH the message AND the stable `.code`
    // (the route's auto-register branch keys on code-first; mirrors this file's
    // .code convention for SWM_SUBSET_NOT_SEALABLE / UNSEALED_SHARE_BLOCKED).
    let notRegisteredErr: any;
    try {
      await agent.publishFromFinalizedAssertion(unregisteredCgId, name);
    } catch (e) {
      notRegisteredErr = e;
    }
    expect(notRegisteredErr).toBeTruthy();
    expect(notRegisteredErr.message).toMatch(/not registered on-chain/i);
    expect(notRegisteredErr.code).toBe('CG_NOT_REGISTERED');

    // Registration happens at PUBLISH time (the /vm/publish route's
    // ensureRegisteredForPublish step). After it, the same sealed asset publishes
    // to VM and confirms — no re-seal, no recreate.
    await agent.ensureRegisteredForPublish(unregisteredCgId);
    const onChainIdAfterRegister = await agent.getContextGraphOnChainId(unregisteredCgId);
    expect(onChainIdAfterRegister).toBeTruthy();

    const pub = await agent.publishFromFinalizedAssertion(unregisteredCgId, name);
    expect(pub.status).toBe('confirmed');
    expect(pub.ual).toBeDefined();
    expect(pub.seal).toBeDefined();
  }, 30_000);

  // #1116 (round 5 FIX 2 → round 9): a no-data precondition must fire BEFORE
  // registration so a doomed publish never burns mint gas. A finalized-but-
  // UNSHARED asset (valid seal, SWM empty) has NO swmShareComplete marker (no
  // promote ever ran), so round 9's marker gate (PUBLISH_NOT_FULL_SHARE) is now
  // the FIRST precondition — it fires before the publisher's CG-not-registered
  // guard, so the CG stays unregistered (no gas). (Round 5's SWM-empty preflight
  // is still present as a deeper backstop, but the marker gate wins here.)
  it('FIX 2: unregistered CG + finalized-but-UNSHARED asset rejects BEFORE registration (no gas burned)', async () => {
    const agent = await createAgent('NoQuadsBeforeRegisterBot');
    // Keep this chain assertion independent from the preceding test, which
    // deliberately registers CG_ID before it completes. Reusing CG_ID made
    // the poller race decide whether this test observed that earlier mint.
    const unregisteredCgId = `${CG_ID}-unshared-precondition`;
    // DELIBERATELY unregistered, local-only CG.
    await agent.createContextGraph({ id: unregisteredCgId, name: 'No Quads Before Register E2E' });

    const name = 'empty-swm-seal';
    await agent.assertion.create(unregisteredCgId, name);
    await agent.assertion.write(unregisteredCgId, name, [
      { subject: `${ENTITY_BASE}:nq`, predicate: 'http://schema.org/name', object: '"No Quads"' },
    ]);
    // Finalize the WM draft (seals it) WITHOUT promoting — SWM stays empty and
    // NO full-share marker is set.
    await agent.assertion.finalize(unregisteredCgId, name);

    let thrown: any;
    try {
      await agent.publishFromFinalizedAssertion(unregisteredCgId, name);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeTruthy();
    // The not-a-full-share precondition fired first — NOT the registration guard.
    expect(thrown.code).toBe('PUBLISH_NOT_FULL_SHARE');
    expect(thrown.message).not.toMatch(/not registered on-chain/i);
    expect(thrown.code).not.toBe('CG_NOT_REGISTERED');

    // And the CG was NEVER registered as a side effect (no gas burned).
    const onChainId = await agent.getContextGraphOnChainId(unregisteredCgId);
    expect(onChainId == null).toBe(true);
  }, 30_000);

  it('rejects a subject-subset share before any partial KA reaches SWM', async () => {
    const agent = await createAgent('SubsetNotSealableBot');
    await registerGraph(agent, 'Subset Not Sealable E2E');

    const name = 'subset-share';
    await writeDraft(agent, name, [
      { subject: `${ENTITY_BASE}:a`, predicate: 'http://schema.org/name', object: '"Entity A"' },
      { subject: `${ENTITY_BASE}:b`, predicate: 'http://schema.org/name', object: '"Entity B"' },
    ]);

    await expect(
      agent.assertion.promote(CG_ID, name, { entities: [`${ENTITY_BASE}:a`] }),
    ).rejects.toMatchObject({ code: 'KA_ATOMIC_SHARE_REQUIRED' });
    expect(await agent.assertion.query(CG_ID, name)).toHaveLength(2);
    expect(
      await agent.publisher.hasSwmShareComplete(
        CG_ID,
        name,
        agent.defaultAgentAddress ?? agent.peerId,
      ),
    ).toBe(false);
  }, 30_000);

  it('discard and recreate cannot resurrect a stale complete-share marker for a subset request', async () => {
    const agent = await createAgent('StaleMarkerBot');
    await registerGraph(agent, 'Stale Marker E2E');

    const name = 'stale-marker';
    const writeAB = () => agent.assertion.write(CG_ID, name, [
      { subject: `${ENTITY_BASE}:a`, predicate: 'http://schema.org/name', object: '"Entity A"' },
      { subject: `${ENTITY_BASE}:b`, predicate: 'http://schema.org/name', object: '"Entity B"' },
    ]);

    // 1. FULL share {A,B} — sets the full-share marker (seal-by-default).
    await agent.assertion.create(CG_ID, name);
    await writeAB();
    const full = await agent.assertion.promote(CG_ID, name);
    expect(full.sealed).toBe(true);

    // 2. Re-open the exact immutable SWM version, discard that mutable draft,
    // then create a replacement. Direct mutation/discard of sealed SWM is blocked.
    await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
    await agent.assertion.discard(CG_ID, name);
    await agent.assertion.create(CG_ID, name);
    await writeAB();

    await expect(
      agent.assertion.promote(CG_ID, name, { entities: [`${ENTITY_BASE}:a`] }),
    ).rejects.toMatchObject({ code: 'KA_ATOMIC_SHARE_REQUIRED' });

    // 4. SWM reconstruction/resealing is refused unconditionally. Legacy
    // root-scoped data remains readable but is never migrated by a write path.
    let thrown: any;
    try {
      await agent.assertion.finalize(CG_ID, name, { layer: 'swm' });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeTruthy();
    expect(thrown.code).toBe('LEGACY_KA_READ_ONLY');
  }, 30_000);

  it('a rejected subset re-share preserves the prior sealed exact SWM version', async () => {
    const agent = await createAgent('SubsetReshareNoDiscardBot');
    await registerGraph(agent, 'Subset Reshare No Discard E2E');

    const name = 'subset-reshare';
    const writeAB = () => agent.assertion.write(CG_ID, name, [
      { subject: `${ENTITY_BASE}:a`, predicate: 'http://schema.org/name', object: '"Entity A"' },
      { subject: `${ENTITY_BASE}:b`, predicate: 'http://schema.org/name', object: '"Entity B"' },
    ]);

    // 1. FULL share {A,B} — sets the full-share marker (seal-by-default).
    await agent.assertion.create(CG_ID, name);
    await writeAB();
    const full = await agent.assertion.promote(CG_ID, name);
    expect(full.sealed).toBe(true);

    // 2. A selective retry is rejected before touching the already-sealed
    // full-share state.
    await agent.assertion.create(CG_ID, name);

    await expect(
      agent.assertion.promote(CG_ID, name, { entities: [`${ENTITY_BASE}:a`] }),
    ).rejects.toMatchObject({ code: 'KA_ATOMIC_SHARE_REQUIRED' });

    const recovered = await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
    expect(recovered.seeded).toBe(2);
    const wm = await agent.assertion.query(CG_ID, name);
    expect(wm.map((quad) => quad.object).sort()).toEqual(['"Entity A"', '"Entity B"']);
  }, 30_000);

  it('rejects a full skipSeal share because v2 SWM content must be seal-bound', async () => {
    const agent = await createAgent('FullSkipSealBot');
    await registerGraph(agent, 'Full SkipSeal E2E');

    const name = 'full-skipseal';
    await writeDraft(agent, name, [
      { subject: `${ENTITY_BASE}:fs`, predicate: 'http://schema.org/name', object: '"Full SkipSeal"' },
    ]);

    await expect(
      agent.assertion.promote(CG_ID, name, { skipSeal: true }),
    ).rejects.toMatchObject({ code: 'UNSEALED_SHARE_BLOCKED' });
    expect(await agent.assertion.query(CG_ID, name)).toHaveLength(1);
  }, 30_000);

  it('discard and recreate publishes only the new exact graph, without stale subjects', async () => {
    const agent = await createAgent('StaleSupersetBot');
    await registerGraph(agent, 'Stale Superset E2E');

    const name = 'stale-superset';
    const A = `${ENTITY_BASE}:a`;
    const B = `${ENTITY_BASE}:b`;
    const C = `${ENTITY_BASE}:c`;
    // First exact version contains {A,C} but is discarded before publication.
    await writeDraft(agent, name, [
      { subject: A, predicate: 'http://schema.org/name', object: '"Entity A"' },
      { subject: C, predicate: 'http://schema.org/name', object: '"Entity C"' },
    ]);
    const first = await agent.assertion.promote(CG_ID, name);
    expect(first.sealed).toBe(true);

    // Re-open and discard the immutable SWM version, then write {A,B} as the
    // next atomic graph. This is the sanctioned replacement lifecycle.
    await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
    await agent.assertion.discard(CG_ID, name);
    await writeDraft(agent, name, [
      { subject: A, predicate: 'http://schema.org/name', object: '"Entity A v2"' },
      { subject: B, predicate: 'http://schema.org/name', object: '"Entity B"' },
    ]);

    const reshare = await agent.assertion.promote(CG_ID, name);
    expect(reshare.sealed).toBe(true);
    expect(reshare.publishReady).toBe(true);
    const pub = await agent.publishFromFinalizedAssertion(CG_ID, name);
    expect(pub.status).toBe('confirmed');

    // 5. The published data graph holds A and B but NOT the stale C.
    const pubA = await agent.query(`SELECT ?n WHERE { <${A}> <http://schema.org/name> ?n }`, CG_ID);
    const pubB = await agent.query(`SELECT ?n WHERE { <${B}> <http://schema.org/name> ?n }`, CG_ID);
    const pubC = await agent.query(`SELECT ?n WHERE { <${C}> <http://schema.org/name> ?n }`, CG_ID);
    expect(pubA.bindings.length).toBeGreaterThan(0);
    expect(pubB.bindings.length).toBeGreaterThan(0);
    expect(pubC.bindings.length).toBe(0);
  }, 40_000);

  it('rejects an overwrite under a stale seal until the prior exact graph is explicitly recovered', async () => {
    const agent = await createAgent('StaleSupersetNoDiscardBot');
    await registerGraph(agent, 'Stale Superset No Discard E2E');

    const name = 'stale-superset-nodiscard';
    const A = `${ENTITY_BASE}:a`;
    const B = `${ENTITY_BASE}:b`;
    const C = `${ENTITY_BASE}:c`;

    // First exact version is sealed and resident in SWM.
    await writeDraft(agent, name, [
      { subject: A, predicate: 'http://schema.org/name', object: '"Entity A"' },
      { subject: C, predicate: 'http://schema.org/name', object: '"Entity C"' },
    ]);
    await agent.assertion.promote(CG_ID, name);

    // 2. A create retry is a no-op and an overwrite is rejected while sealed.
    await agent.assertion.create(CG_ID, name);
    await expect(agent.assertion.write(CG_ID, name, [
      { subject: A, predicate: 'http://schema.org/name', object: '"Entity A v2"' },
      { subject: B, predicate: 'http://schema.org/name', object: '"Entity B"' },
    ])).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_REQUIRED' });

    const recovered = await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
    expect(recovered.seeded).toBe(2);
    const recoveredWm = await agent.assertion.query(CG_ID, name);
    expect(recoveredWm.map((quad) => quad.subject).sort()).toEqual([A, C].sort());
  }, 40_000);

  it('a rejected subset request cannot alter exact-graph pullFrom recovery', async () => {
    const agent = await createAgent('DirectPullSubsetBot');
    await registerGraph(agent, 'Direct Pull Subset E2E');

    const name = 'direct-pull-subset';
    const A = `${ENTITY_BASE}:a`;
    const B = `${ENTITY_BASE}:b`;

    // 1. FULL share {A, B} — seals (stale seal {A,B}) + sets the full-share marker.
    await writeDraft(agent, name, [
      { subject: A, predicate: 'http://schema.org/name', object: '"Entity A"' },
      { subject: B, predicate: 'http://schema.org/name', object: '"Entity B"' },
    ]);
    const full = await agent.assertion.promote(CG_ID, name);
    expect(full.sealed).toBe(true);

    // 2. A selective retry against the sealed asset is rejected before
    // touching the exact SWM recovery source.
    await agent.assertion.create(CG_ID, name);

    await expect(
      agent.assertion.promote(CG_ID, name, { entities: [A] }),
    ).rejects.toMatchObject({ code: 'KA_ATOMIC_SHARE_REQUIRED' });

    const pulled = await agent.assertion.pullFrom(CG_ID, name, 'swm', { onConflict: 'replace' });
    expect(pulled.seeded).toBe(2);
    const wm = await agent.assertion.query(CG_ID, name);
    expect(wm.map((quad) => quad.object).sort()).toEqual(['"Entity A"', '"Entity B"']);
  }, 40_000);

  // ── round 9: ONE seal-lifecycle invariant (the seal exists IFF a sealed,
  // COMPLETE full share resident in SWM). Every staleness path → blocked. ──

  // Probe: does the assertion SEAL exist on the name-keyed assertion URI in _meta?
});
